import type {
  ComposerToolProps,
  Context,
  PluginUi,
  Shortcuts,
} from "@buzz/author";

export const QUEUE_TOGGLE_SHORTCUT_ID = "toggle-queue-next";
export const QUEUE_TOGGLE_TOOL_ID = "antigravity-queue-next";

type ElementLike = {
  closest?(selector: string): unknown;
};

type DocumentLike = {
  activeElement?: ElementLike | null;
};

type MountedThreadComposer = {
  channelId: string;
  threadRootId: string;
  getElement: () => ElementLike | null;
  isWorking: () => boolean;
};

export type QueueToggleStore = Readonly<{
  isArmed(channelId: string, threadRootId: string): boolean;
  arm(channelId: string, threadRootId: string): void;
  disarm(channelId: string, threadRootId: string): void;
  toggle(channelId: string, threadRootId: string): boolean;
  consume(channelId: string, threadRootId: string): boolean;
  pruneInactive(isWorking: (channelId: string, threadRootId: string) => boolean): void;
  subscribe(listener: () => void): () => void;
  clear(): void;
}>;

export type QueueToggleRegistration = Readonly<{
  store: QueueToggleStore;
  dispose(): void;
}>;

function threadKeyFor(channelId: string, threadRootId: string): string {
  return `${channelId}\u0000${threadRootId}`;
}

export function createQueueToggleStore(): QueueToggleStore {
  const armed = new Map<string, Readonly<{ channelId: string; threadRootId: string }>>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners even if one throws.
      }
    }
  }

  function isArmed(channelId: string, threadRootId: string): boolean {
    if (!channelId || !threadRootId) return false;
    return armed.has(threadKeyFor(channelId, threadRootId));
  }

  function arm(channelId: string, threadRootId: string): void {
    if (!channelId || !threadRootId) return;
    const key = threadKeyFor(channelId, threadRootId);
    if (armed.has(key)) return;
    armed.set(key, { channelId, threadRootId });
    notify();
  }

  function disarm(channelId: string, threadRootId: string): void {
    if (!channelId || !threadRootId) return;
    if (armed.delete(threadKeyFor(channelId, threadRootId))) {
      notify();
    }
  }

  function toggle(channelId: string, threadRootId: string): boolean {
    if (!channelId || !threadRootId) return false;
    const key = threadKeyFor(channelId, threadRootId);
    if (armed.delete(key)) {
      notify();
      return false;
    }
    armed.set(key, { channelId, threadRootId });
    notify();
    return true;
  }

  function consume(channelId: string, threadRootId: string): boolean {
    if (!channelId || !threadRootId) return false;
    const key = threadKeyFor(channelId, threadRootId);
    if (!armed.delete(key)) return false;
    notify();
    return true;
  }

  function pruneInactive(
    isWorking: (channelId: string, threadRootId: string) => boolean,
  ): void {
    let changed = false;
    for (const [key, entry] of Array.from(armed.entries())) {
      if (!isWorking(entry.channelId, entry.threadRootId)) {
        armed.delete(key);
        changed = true;
      }
    }
    if (changed) notify();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function clear(): void {
    if (armed.size === 0) return;
    armed.clear();
    notify();
  }

  return {
    isArmed,
    arm,
    disarm,
    toggle,
    consume,
    pruneInactive,
    subscribe,
    clear,
  };
}

function readPluginUi(ctx: Context): Partial<PluginUi> | undefined {
  try {
    const candidate = ctx.reflect?.get?.("ui");
    if (candidate && typeof candidate === "object") {
      return candidate as Partial<PluginUi>;
    }
  } catch {
    // Host reflect.get("ui") unavailable or threw; fall back to plain pill styles.
  }
  return undefined;
}

function readShortcuts(ctx: Context): Shortcuts | undefined {
  if (typeof ctx.shortcuts?.register === "function") {
    return ctx.shortcuts;
  }
  try {
    const candidate = ctx.reflect?.get?.("shortcuts");
    if (candidate && typeof candidate === "object" && typeof (candidate as Shortcuts).register === "function") {
      return candidate as Shortcuts;
    }
  } catch {
    // Host lacks shortcuts service.
  }
  return undefined;
}

function composerContainerOf(el: ElementLike | null | undefined): unknown {
  if (!el || typeof el.closest !== "function") return null;
  return el.closest("form[data-message-composer]") ?? el.closest("form") ?? null;
}

function paneContainerOf(el: ElementLike | null | undefined): unknown {
  if (!el || typeof el.closest !== "function") return null;
  return el.closest("[data-panel-workspace]") ?? el.closest("[data-main-workspace]") ?? null;
}

function extractAddressedPubkeys(props: ComposerToolProps): readonly string[] | undefined {
  const list = props.audience?.recipients ?? props.recipients;
  if (!list || list.length === 0) return undefined;
  const pubkeys: string[] = [];
  for (const recipient of list) {
    if (recipient?.pubkey) pubkeys.push(recipient.pubkey);
  }
  return pubkeys.length > 0 ? pubkeys : undefined;
}

export function registerQueueToggle(
  ctx: Context,
  deps: Readonly<{
    store: QueueToggleStore;
    hasWorkingAgentInThread(
      channelId: string,
      threadRootId: string,
      addressedPubkeys?: readonly string[],
    ): boolean;
    subscribeWorkState(listener: () => void): () => void;
  }>,
): QueueToggleRegistration {
  const React = ctx.react;
  const { store, hasWorkingAgentInThread, subscribeWorkState } = deps;
  const mountedComposers = new Set<MountedThreadComposer>();

  const unsubscribeWork = subscribeWorkState(() => {
    store.pruneInactive((channelId, threadRootId) =>
      hasWorkingAgentInThread(channelId, threadRootId),
    );
  });

  function resolveFocusedThreadComposer(): MountedThreadComposer | undefined {
    if (mountedComposers.size === 0) return undefined;
    const doc = (globalThis as { document?: DocumentLike }).document;
    const activeEl = doc?.activeElement ?? null;
    if (!activeEl) return undefined;

    const activeForm = composerContainerOf(activeEl);
    if (activeForm) {
      for (const entry of mountedComposers) {
        if (!entry.isWorking()) continue;
        const entryForm = composerContainerOf(entry.getElement());
        if (entryForm && entryForm === activeForm) {
          return entry;
        }
      }
      // Focus is inside a composer form that is not a working Antigravity thread.
      return undefined;
    }

    // Fallback when composer DOM omits <form>: match only if activeElement is inside
    // a thread composer surface and uniquely identifies a working thread in the same pane.
    const inThreadComposer =
      typeof activeEl.closest === "function" &&
      Boolean(
        activeEl.closest('[data-message-composer][data-thread]') ??
          activeEl.closest('[data-composer-surface][data-thread]'),
      );
    if (!inThreadComposer) return undefined;

    const activePane = paneContainerOf(activeEl);
    const candidates: MountedThreadComposer[] = [];
    for (const entry of mountedComposers) {
      if (!entry.isWorking()) continue;
      if (activePane) {
        const entryPane = paneContainerOf(entry.getElement());
        if (entryPane && entryPane !== activePane) continue;
      }
      candidates.push(entry);
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  function QueueIcon() {
    return (
      <svg
        width={12}
        height={12}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={true}
        style={{ flexShrink: 0 }}
      >
        <circle cx="8" cy="8" r="6" />
        <path d="M8 4.8V8l2.2 1.4" />
      </svg>
    );
  }

  function QueueNextPill(props: ComposerToolProps) {
    const channelId = props.channelId?.trim() || "";
    const threadRootId = props.threadRootId?.trim() || "";
    const isThread = channelId.length > 0 && threadRootId.length > 0;
    const addressedPubkeys = extractAddressedPubkeys(props);
    const anchorRef = React.useRef<ElementLike | null>(null);
    const [, setTick] = React.useState(0);

    const isWorkingNow = () =>
      isThread &&
      !props.disabled &&
      hasWorkingAgentInThread(channelId, threadRootId, addressedPubkeys);

    const entryRef = React.useRef<MountedThreadComposer | null>(null);
    if (!entryRef.current) {
      entryRef.current = {
        channelId,
        threadRootId,
        getElement: () => anchorRef.current,
        isWorking: isWorkingNow,
      };
    } else {
      entryRef.current.channelId = channelId;
      entryRef.current.threadRootId = threadRootId;
      entryRef.current.isWorking = isWorkingNow;
    }

    React.useEffect(() => {
      const bump = () => setTick((n: number) => n + 1);
      const unsubStore = store.subscribe(bump);
      const unsubWork = subscribeWorkState(bump);
      const entry = entryRef.current;
      if (isThread && entry) {
        mountedComposers.add(entry);
      }
      return () => {
        if (entry) {
          mountedComposers.delete(entry);
        }
        unsubStore();
        unsubWork();
      };
    }, [isThread, channelId, threadRootId]);

    if (!isThread || props.disabled) {
      return null;
    }

    const working = hasWorkingAgentInThread(channelId, threadRootId, addressedPubkeys);
    if (!working) {
      return null;
    }

    const armed = store.isArmed(channelId, threadRootId);
    if (!armed) {
      // Zero-footprint anchor inside the thread composer <form> so Ctrl+Q can match
      // document.activeElement to this exact thread while staying invisible in steer mode.
      return (
        <span
          ref={(node: unknown) => {
            anchorRef.current = (node as ElementLike | null) ?? null;
          }}
          aria-hidden={true}
          data-antigravity-queue-anchor=""
          style={{ display: "none" }}
        />
      );
    }

    const ui = readPluginUi(ctx);
    const pillContent = (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
        }}
      >
        <QueueIcon />
        <span>Queue</span>
        <span aria-hidden={true} style={{ opacity: 0.72, fontSize: "11px" }}>
          ×
        </span>
      </span>
    );

    const handleCancelQueue = () => {
      store.disarm(channelId, threadRootId);
      props.focus?.();
    };

    if (typeof ui?.Badge === "function") {
      const Badge = ui.Badge;
      return (
        <button
          ref={(node: unknown) => {
            anchorRef.current = (node as ElementLike | null) ?? null;
          }}
          type="button"
          aria-pressed={true}
          aria-label="Queue next message enabled. Click or press Ctrl+Q to steer instead."
          title="Next message will queue behind the active turn (Ctrl+Q or click to steer instead)"
          data-antigravity-queue-pill="armed"
          onClick={handleCancelQueue}
          style={{
            display: "inline-flex",
            alignItems: "center",
            padding: 0,
            border: "none",
            background: "transparent",
            cursor: "pointer",
            font: "inherit",
            lineHeight: 1,
          }}
        >
          <Badge tone="warning">{pillContent}</Badge>
        </button>
      );
    }

    return (
      <button
        ref={(node: unknown) => {
          anchorRef.current = (node as ElementLike | null) ?? null;
        }}
        type="button"
        aria-pressed={true}
        aria-label="Queue next message enabled. Click or press Ctrl+Q to steer instead."
        title="Next message will queue behind the active turn (Ctrl+Q or click to steer instead)"
        data-antigravity-queue-pill="armed"
        onClick={handleCancelQueue}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          padding: "2px 8px",
          borderRadius: "var(--radius-capsule, 999px)",
          border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.18))",
          background: "var(--affordance-subtle, rgba(255, 255, 255, 0.1))",
          color: "var(--text-standard, inherit)",
          font: "inherit",
          fontSize: "12px",
          fontWeight: 500,
          lineHeight: 1.4,
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        {pillContent}
      </button>
    );
  }

  if (typeof ctx.conversation?.registerTool === "function") {
    ctx.conversation.registerTool({
      id: QUEUE_TOGGLE_TOOL_ID,
      title: "Queue next message",
      order: 50,
      ...(ctx.conversation.sendTools === true ? { placement: "send" as const } : {}),
      component: QueueNextPill,
    });
  }

  const shortcuts = readShortcuts(ctx);
  if (shortcuts) {
    shortcuts.register({
      id: QUEUE_TOGGLE_SHORTCUT_ID,
      title: "Toggle queue next message (Antigravity)",
      binding: [
        { key: "q", ctrl: true },
        { key: "q", alt: true, shift: true },
      ],
      allowInEditable: true,
      when: () => resolveFocusedThreadComposer() !== undefined,
      run: () => {
        const focused = resolveFocusedThreadComposer();
        if (!focused) return;
        store.toggle(focused.channelId, focused.threadRootId);
      },
    });
  }

  return {
    store,
    dispose() {
      unsubscribeWork();
      mountedComposers.clear();
      store.clear();
    },
  };
}
