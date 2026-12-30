import { render } from "preact";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComposerAction, SessionUiMessage } from "../shared/protocol";
import { Composer, type ImagePreview, type OpenImagePreview } from "./composer";
import { createFeedMotion, prepareMessageRise } from "./motion";
import { SessionClientContext, ViewActiveContext, useViewActive, type SessionClient } from "./session-client";
import { useSessionState } from "./session-state";
import { Transcript } from "./transcript";
import { extractTurnAnchors, TurnNav } from "./turn-nav";

export interface MountedChat {
  unmount(): void;
  setActive(active: boolean): void;
  setComposerActions(actions: readonly ComposerAction[]): void;
}

function useComposerBinding(initialMessages?: readonly SessionUiMessage[]) {
  const session = useSessionState(initialMessages);
  const [previewImage, setPreviewImage] = useState<ImagePreview | null>(null);
  const onPreviewImage = useCallback<OpenImagePreview>((src, trigger) => setPreviewImage({ src, trigger }), []);
  const onClosePreview = useCallback(() => setPreviewImage(null), []);
  return {
    ...session,
    composerProps: {
      state: session.state,
      setDraftText: session.setDraftText,
      addFiles: session.addFiles,
      removeImage: session.removeImage,
      removeFile: session.removeFile,
      onMcpAction: session.runMcpAction,
      previewImage,
      onPreviewImage,
      onClosePreview,
    },
  };
}

function App({ initialMessages, composerActions }: { initialMessages?: readonly SessionUiMessage[]; composerActions?: readonly ComposerAction[] }) {
  const { state, submit, submitCommand, dismissWarning, composerProps } = useComposerBinding(initialMessages);
  const active = useViewActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const listRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const suppressAutoStick = useRef(false);
  const lastScroll = useRef({ top: 0, height: 0, viewportHeight: 0 });
  const [showJump, setShowJump] = useState(false);
  const turns = useMemo(() => extractTurnAnchors(state.messages), [state.messages]);

  const pinToBottom = useCallback(() => {
    const list = listRef.current;
    if (!list?.clientHeight) return;
    list.scrollTop = list.scrollHeight;
    lastScroll.current = { top: list.scrollTop, height: list.scrollHeight, viewportHeight: list.clientHeight };
  }, []);

  const handleWheel = useCallback((ev: WheelEvent) => {
    const list = listRef.current;
    if (ev.deltaY >= 0 || !list?.scrollTop) return;
    let target = ev.target instanceof Element ? ev.target : null;
    while (target && target !== list) {
      const { overflowX, overflowY } = window.getComputedStyle(target);
      if ((target.scrollTop > 0 && (overflowY === "auto" || overflowY === "scroll")) ||
          (target.scrollWidth > target.clientWidth && (overflowX === "auto" || overflowX === "scroll"))) return;
      target = target.parentElement;
    }
    stickToBottom.current = false;
  }, []);

  const handleScroll = () => {
    const list = listRef.current;
    if (!activeRef.current || !list?.clientHeight) return;
    const prev = lastScroll.current;
    const { scrollHeight, scrollTop, clientHeight } = list;
    const dist = scrollHeight - scrollTop - clientHeight;
    const layoutChanged = scrollHeight !== prev.height || clientHeight !== prev.viewportHeight;
    if (dist <= 2) {
      if (!suppressAutoStick.current) stickToBottom.current = true;
    } else {
      suppressAutoStick.current = false;
      if (!layoutChanged && scrollTop < prev.top - 2) stickToBottom.current = false;
    }
    setShowJump(!stickToBottom.current && dist > 2);
    lastScroll.current = { top: scrollTop, height: scrollHeight, viewportHeight: clientHeight };
  };

  useLayoutEffect(() => {
    const list = listRef.current;
    const inner = innerRef.current;
    if (!active || !list || !inner) return;
    if (stickToBottom.current) {
      pinToBottom();
    } else if (lastScroll.current.height > 0 && list.scrollTop === 0 && lastScroll.current.top > 0) {
      list.scrollTop = lastScroll.current.top;
      lastScroll.current = { top: list.scrollTop, height: list.scrollHeight, viewportHeight: list.clientHeight };
      setShowJump(list.scrollHeight - list.scrollTop - list.clientHeight > 2);
    }
    const motion = createFeedMotion(list, inner, stickToBottom);
    const observer = new ResizeObserver(() => {
      if (!activeRef.current || !list.clientHeight) return;
      if (motion.follow()) return;
      if (stickToBottom.current) pinToBottom();
      else handleScroll();
    });
    observer.observe(inner);
    observer.observe(list);
    list.addEventListener("wheel", handleWheel, { passive: true });
    return () => {
      observer.disconnect();
      motion.dispose();
      list.removeEventListener("wheel", handleWheel);
    };
  }, [active, handleWheel]);

  const detachFromBottom = useCallback(() => { stickToBottom.current = false; }, []);
  const jumpToBottom = useCallback(() => {
    suppressAutoStick.current = false;
    stickToBottom.current = true;
    pinToBottom();
    setShowJump(false);
  }, [pinToBottom]);
  const jumpToTurn = useCallback((target: HTMLElement) => {
    const list = listRef.current;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const rawTop = targetRect.top - listRect.top + list.scrollTop - 16;
    const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
    const clampedTop = Math.max(0, Math.min(rawTop, maxScroll));
    const jumpingAwayFromBottom = clampedTop < maxScroll - 2;
    if (jumpingAwayFromBottom || list.scrollHeight - list.scrollTop - list.clientHeight > 2) {
      stickToBottom.current = false;
    }
    suppressAutoStick.current = jumpingAwayFromBottom && Math.abs(clampedTop - list.scrollTop) > 2;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    list.scrollTo({ top: clampedTop, behavior: reducedMotion ? "auto" : "smooth" });
    list.focus({ preventScroll: true });
  }, []);
  const handleSubmit = useCallback(() => {
    const rise = innerRef.current ? prepareMessageRise(innerRef.current) : undefined;
    if (!submit()) return;
    jumpToBottom();
    rise?.();
  }, [submit, jumpToBottom]);
  const handleTriggerAction = useCallback((action: ComposerAction) => {
    const rise = innerRef.current ? prepareMessageRise(innerRef.current) : undefined;
    if (!submitCommand(action.command)) return;
    jumpToBottom();
    rise?.();
  }, [submitCommand, jumpToBottom]);

  return (
    <div class="shell">
      <div class="transcript-pane">
        <div class="messages" ref={listRef} onScroll={handleScroll} role="region" aria-label="Conversation" tabIndex={-1}>
          <Transcript state={state} innerRef={innerRef} scrollContainerRef={listRef} onBeforeProgrammaticScroll={detachFromBottom} onPreviewImage={composerProps.onPreviewImage} onDismissWarning={dismissWarning} />
        </div>
        <TurnNav turns={turns} scrollContainerRef={listRef} innerRef={innerRef} active={active} onJumpToTurn={jumpToTurn} />
        {showJump && (
          <button
            type="button" class="jump-to-bottom" title="Jump to bottom" aria-label="Jump to bottom"
            onClick={() => { jumpToBottom(); listRef.current?.focus({ preventScroll: true }); }}
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M4.5 5.5 10 10l5.5-4.5m-11 5L10 15l5.5-4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        )}
      </div>
      <Composer {...composerProps} composerActions={composerActions} onTriggerAction={handleTriggerAction} onSubmit={handleSubmit} />
    </div>
  );
}

function DraftApp({ initialMessages }: { initialMessages?: readonly SessionUiMessage[] }) {
  const { submit, composerProps } = useComposerBinding(initialMessages);
  const handleSubmit = useCallback(() => { submit(); }, [submit]);
  const handleSubmitAndStay = useCallback(() => { submit({ stay: true }); }, [submit]);
  return <Composer {...composerProps} onSubmit={handleSubmit} onSubmitAndStay={handleSubmitAndStay} draftMode />;
}

export function mountChat(
  root: HTMLElement,
  client: SessionClient,
  initialMessages?: readonly SessionUiMessage[],
  initialComposerActions: readonly ComposerAction[] = [],
): MountedChat {
  let currentActive = true;
  let currentActions = initialComposerActions;
  const renderMounted = () => render(
    <SessionClientContext.Provider value={client}>
      <ViewActiveContext.Provider value={currentActive}>
        <App initialMessages={initialMessages} composerActions={currentActions} />
      </ViewActiveContext.Provider>
    </SessionClientContext.Provider>,
    root,
  );
  renderMounted();
  return {
    unmount() { render(null, root); },
    setActive(next: boolean) {
      if (next === currentActive) return;
      currentActive = next;
      renderMounted();
    },
    setComposerActions(next: readonly ComposerAction[]) {
      if (next === currentActions) return;
      currentActions = next;
      renderMounted();
    },
  };
}

export function mountDraftComposer(root: HTMLElement, client: SessionClient, initialMessages?: readonly SessionUiMessage[]): () => void {
  render(
    <SessionClientContext.Provider value={client}>
      <DraftApp initialMessages={initialMessages} />
    </SessionClientContext.Provider>,
    root,
  );
  return () => render(null, root);
}
