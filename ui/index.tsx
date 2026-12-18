import { render } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { HostToWebviewMessage } from "../shared/protocol";
import { Composer, type ImagePreview, type OpenImagePreview } from "./composer";
import { HostBridgeContext, ViewActiveContext, useViewActive, type HostBridge } from "./host";

export { ViewActiveContext, useViewActive } from "./host";

export interface MountedChat {
  unmount(): void;
  setActive(active: boolean): void;
}
import { useSessionState } from "./session-state";
import { Transcript } from "./transcript";

function App({ initialMessages }: { initialMessages?: readonly HostToWebviewMessage[] }) {
  const { state, setDraftText, addFiles, addResolvedFiles, removeImage, removeFile, submit, runMcpAction } = useSessionState(initialMessages);
  const [previewImage, setPreviewImage] = useState<ImagePreview | null>(null);
  const openPreview = useCallback<OpenImagePreview>((src, trigger) => setPreviewImage({ src, trigger }), []);
  const closePreview = useCallback(() => setPreviewImage(null), []);

  const active = useViewActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const listRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lastScroll = useRef({ top: 0, height: 0, viewportHeight: 0 });
  const [showJump, setShowJump] = useState(false);

  const pinToBottom = () => {
    const list = listRef.current;
    if (!list || !list.clientHeight) return;
    list.scrollTop = list.scrollHeight;
    lastScroll.current = { top: list.scrollTop, height: list.scrollHeight, viewportHeight: list.clientHeight };
  };

  const handleWheel = (ev: WheelEvent) => {
    if (ev.deltaY >= 0 || !listRef.current?.scrollTop) return;
    let target = ev.target instanceof Element ? ev.target : null;
    while (target && target !== ev.currentTarget) {
      const { overflowX, overflowY } = window.getComputedStyle(target);
      if ((target.scrollTop > 0 && (overflowY === "auto" || overflowY === "scroll")) ||
          (target.scrollWidth > target.clientWidth && (overflowX === "auto" || overflowX === "scroll"))) return;
      target = target.parentElement;
    }
    stickToBottom.current = false;
  };

  const handleScroll = () => {
    if (!activeRef.current) return;
    const list = listRef.current;
    if (!list) return;
    const previous = lastScroll.current;
    const { scrollHeight, scrollTop, clientHeight } = list;
    if (clientHeight === 0) return;
    const distFromBottom = scrollHeight - scrollTop - clientHeight;
    const layoutChanged = scrollHeight !== previous.height || clientHeight !== previous.viewportHeight;
    if (distFromBottom <= 2) {
      stickToBottom.current = true;
    } else if (!layoutChanged && scrollTop < previous.top - 2) {
      stickToBottom.current = false;
    }
    setShowJump(!stickToBottom.current && distFromBottom > 2);
    lastScroll.current = { top: scrollTop, height: scrollHeight, viewportHeight: clientHeight };
  };

  useLayoutEffect(() => {
    if (!active) return;
    const list = listRef.current;
    const inner = innerRef.current;
    if (!list || !inner) return;
    if (stickToBottom.current) {
      pinToBottom();
    } else if (lastScroll.current.height > 0 && list.scrollTop === 0 && lastScroll.current.top > 0) {
      list.scrollTop = lastScroll.current.top;
      lastScroll.current = { top: list.scrollTop, height: list.scrollHeight, viewportHeight: list.clientHeight };
      setShowJump(list.scrollHeight - list.scrollTop - list.clientHeight > 2);
    }
    const observer = new ResizeObserver(() => {
      if (!activeRef.current || !list.clientHeight) return;
      if (stickToBottom.current) pinToBottom();
      else handleScroll();
    });
    observer.observe(inner);
    observer.observe(list);
    return () => observer.disconnect();
  }, [active]);

  const detachFromBottom = useCallback(() => {
    stickToBottom.current = false;
  }, []);

  const jumpToBottom = () => {
    stickToBottom.current = true;
    pinToBottom();
    setShowJump(false);
  };

  const handleSubmit = () => {
    if (submit()) jumpToBottom();
  };

  return (
    <div class="shell">
      <div class="transcript-pane">
        <div class="messages" ref={listRef} onScroll={handleScroll} onWheel={handleWheel}
          role="region" aria-label="Conversation" tabIndex={-1}>
          <Transcript
            state={state}
            innerRef={innerRef}
            scrollContainerRef={listRef}
            onBeforeProgrammaticScroll={detachFromBottom}
            onPreviewImage={openPreview}
          />
        </div>
        {showJump && (
          <button
            type="button"
            class="jump-to-bottom"
            title="Jump to bottom"
            aria-label="Jump to bottom"
            onClick={() => {
              jumpToBottom();
              listRef.current?.focus({ preventScroll: true });
            }}
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path
                d="M4.5 5.5 10 10l5.5-4.5m-11 5L10 15l5.5-4.5"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
      <Composer
        state={state}
        setDraftText={setDraftText}
        addFiles={addFiles}
        addResolvedFiles={addResolvedFiles}
        removeImage={removeImage}
        removeFile={removeFile}
        onSubmit={handleSubmit}
        onMcpAction={runMcpAction}
        previewImage={previewImage}
        onPreviewImage={openPreview}
        onClosePreview={closePreview}
      />
    </div>
  );
}

function DraftApp({ initialMessages }: { initialMessages?: readonly HostToWebviewMessage[] }) {
  const { state, setDraftText, addFiles, addResolvedFiles, removeImage, removeFile, submit, runMcpAction } = useSessionState(initialMessages);
  const [previewImage, setPreviewImage] = useState<ImagePreview | null>(null);
  const openPreview = useCallback<OpenImagePreview>((src, trigger) => setPreviewImage({ src, trigger }), []);
  const closePreview = useCallback(() => setPreviewImage(null), []);

  return (
    <Composer
      state={state}
      setDraftText={setDraftText}
      addFiles={addFiles}
      addResolvedFiles={addResolvedFiles}
      removeImage={removeImage}
      removeFile={removeFile}
      onSubmit={() => { submit(); }}
      onMcpAction={runMcpAction}
      previewImage={previewImage}
      onPreviewImage={openPreview}
      onClosePreview={closePreview}
      draftMode
    />
  );
}

export function mountChat(
  root: HTMLElement,
  host: HostBridge,
  initialMessages?: readonly HostToWebviewMessage[],
  sessionKey?: string,
): MountedChat {
  let currentActive = true;
  const renderMounted = (active: boolean) => {
    render(
      <HostBridgeContext.Provider key={sessionKey} value={host}>
        <ViewActiveContext.Provider value={active}>
          <App initialMessages={initialMessages} />
        </ViewActiveContext.Provider>
      </HostBridgeContext.Provider>,
      root,
    );
  };
  renderMounted(currentActive);
  return {
    unmount() {
      render(null, root);
    },
    setActive(next: boolean) {
      if (next === currentActive) return;
      currentActive = next;
      renderMounted(currentActive);
    },
  };
}

export function mountDraftComposer(
  root: HTMLElement,
  host: HostBridge,
  initialMessages?: readonly HostToWebviewMessage[],
): () => void {
  render(
    <HostBridgeContext.Provider value={host}>
      <DraftApp initialMessages={initialMessages} />
    </HostBridgeContext.Provider>,
    root,
  );
  return () => render(null, root);
}
