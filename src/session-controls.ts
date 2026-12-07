import type {
  Agent,
  Context,
  SessionControlAction,
  SessionControls,
  SessionPlace,
  SessionScope,
  SessionState,
} from "@buzz/author";
import {
  applySessionConfigOptions,
  CANCEL_GRACE_TIMEOUT_MS,
  tryReopenSession,
  type AcpBridgePool,
  type FrontProcessLease,
} from "./acp-bridge.ts";
import type { ConversationBindingStore } from "./bindings.ts";
import {
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  resolveTurnModelAndEffort,
  type AntigravityConfig,
} from "./config.ts";
import type { AntigravityProviderDefaults } from "./provider.ts";
import {
  DESKTOP_HOST_UNAVAILABLE,
  DISPOSED_RUNTIME_ERROR,
  isDesktopHost,
  resolveConversationWorkspaces,
  slotKeyFor,
} from "./utils.ts";

export type SessionControlsDeps = Readonly<{
  ctx: Context;
  bridgePool: AcpBridgePool;
  bindings: ConversationBindingStore;
  getProviderDefaults?: () => AntigravityProviderDefaults;
  isDisposed: () => boolean;
  isSlotActive: (slotKey: string) => boolean;
  interruptSlot: (slotKey: string) => Promise<void>;
  invalidateBindingGeneration: (slotKey: string) => void;
}>;

export type SessionControlsRuntime = Readonly<{
  readonly controls: SessionControls<AntigravityConfig>;
  notify(): void;
  waitForCompaction(slotKey: string): Promise<void>;
  cancelForAgent(agentKey: string): Promise<void>;
  dispose(): Promise<void>;
}>;

type ActiveCompaction = {
  readonly agentKey: string;
  readonly promise: Promise<void>;
  cancel?: () => Promise<void>;
};

export function conversationKeyForPlace(
  config: AntigravityConfig,
  place: SessionPlace,
): string {
  if ((config.scope === "thread" || place.isolated) && place.root) {
    return `${place.channelId}/${place.root}`;
  }
  return place.channelId;
}

export function createSessionControls(
  deps: SessionControlsDeps,
): SessionControlsRuntime {
  const listeners = new Set<() => void>();
  const compactingSlots = new Map<string, ActiveCompaction>();

  function notify(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners if one throws.
      }
    }
  }

  function scope(agent: Agent<AntigravityConfig>): SessionScope {
    return normalizeConfig(agent.config).scope;
  }

  function state(agent: Agent<AntigravityConfig>, place: SessionPlace): SessionState {
    if (agent.protection) return "unavailable";
    if (!isDesktopHost(deps.ctx)) return "unavailable";
    if (deps.isDisposed()) return "unavailable";
    if (place.community || !place.channelId) return "unavailable";

    const config = normalizeConfig(agent.config);
    const conversationKey = conversationKeyForPlace(config, place);
    const key = slotKeyFor(agent.key, conversationKey);

    if (compactingSlots.has(key)) return "compacting";
    if (deps.isSlotActive(key)) return "active";
    return "idle";
  }

  async function run(
    agent: Agent<AntigravityConfig>,
    place: SessionPlace,
    action: SessionControlAction,
    reset?: (change: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    if (agent.protection) {
      throw new Error(PROTECTION_UNAVAILABLE);
    }
    if (!isDesktopHost(deps.ctx)) {
      throw new Error(DESKTOP_HOST_UNAVAILABLE);
    }
    if (deps.isDisposed()) {
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }
    if (place.community || !place.channelId) {
      throw new Error("Session controls are not available for this conversation scope.");
    }
    const config = normalizeConfig(agent.config);
    const conversationKey = conversationKeyForPlace(config, place);
    const key = slotKeyFor(agent.key, conversationKey);

    if (action === "interrupt") {
      const compacting = compactingSlots.get(key);
      if (compacting?.cancel) {
        await compacting.cancel();
      }
      await deps.interruptSlot(key);
      return;
    }

    if (action === "new") {
      if (compactingSlots.has(key)) {
        throw new Error(
          "Cannot start a new session while compaction is in progress.",
        );
      }
      const clear = async (): Promise<void> => {
        deps.invalidateBindingGeneration(key);
        await deps.bindings.delete(agent.key, conversationKey);
        notify();
      };
      if (reset) {
        await reset(clear);
      } else {
        await clear();
      }
      return;
    }

    if (action === "compact") {
      if (compactingSlots.has(key)) {
        throw new Error("This conversation is already compacting.");
      }
      if (deps.isSlotActive(key)) {
        throw new Error(
          "Cannot compact while a turn is currently running. Stop or wait for the active turn first.",
        );
      }

      let resolveCompactDone!: () => void;
      const compactDone = new Promise<void>((resolve) => {
        resolveCompactDone = resolve;
      });
      let cancelRequested = false;
      let activeCancel: (() => Promise<void>) | undefined;
      const entry: ActiveCompaction = {
        agentKey: agent.key,
        promise: compactDone,
        cancel: async () => {
          cancelRequested = true;
          await activeCancel?.();
        },
      };
      compactingSlots.set(key, entry);
      notify();

      let lease: FrontProcessLease | undefined;
      let openedSessionId: string | undefined;
      let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        const binding = await deps.bindings.get(agent.key, conversationKey);
        if (cancelRequested || deps.isDisposed()) {
          throw new Error("Antigravity session compaction was cancelled.");
        }
        if (!binding) {
          throw new Error(
            "No Antigravity session exists for this conversation yet. Send a message first before compacting.",
          );
        }

        const {
          cwd,
          agentWorkspace,
          hasConversationFolder,
        } = await resolveConversationWorkspaces(
          deps.ctx,
          agent.key,
          place,
          config.workspace,
        );
        if (cancelRequested || deps.isDisposed()) {
          throw new Error("Antigravity session compaction was cancelled.");
        }
        if (binding.workspace && binding.workspace !== cwd) {
          throw new Error(
            "The agent workspace changed since this Antigravity session was created. Start a new session or send a message first.",
          );
        }

        lease = await deps.bridgePool.acquire(
          agent.key,
          config.sandbox,
          cwd,
          config.includeDefaultCustomizations,
          hasConversationFolder && agentWorkspace !== cwd
            ? { homeWorkspace: agentWorkspace, additionalDirs: [agentWorkspace] }
            : undefined,
        );
        if (cancelRequested || deps.isDisposed()) {
          throw new Error("Antigravity session compaction was cancelled.");
        }
        const client = lease.client;

        const opened = await tryReopenSession(client, {
          sessionId: binding.sessionId,
          cwd,
          mcpServers: [],
          systemPrompt: "",
        });
        if (!opened) {
          throw new Error(
            "Could not reopen the saved Antigravity session for compaction. The session may have expired or been removed; start a new session or send a message first.",
          );
        }

        openedSessionId = opened.sessionResult.sessionId;
        const activeSessionId = openedSessionId;
        activeCancel = async () => {
          try {
            await client.sessionCancel(activeSessionId);
          } catch {
            // Best-effort cancel.
          }
          if (!cancelGraceTimer) {
            cancelGraceTimer = setTimeout(() => {
              cancelGraceTimer = undefined;
              client.abortSessionPrompts(
                activeSessionId,
                "Antigravity session compaction was cancelled.",
              );
            }, CANCEL_GRACE_TIMEOUT_MS);
          }
        };

        if (cancelRequested || deps.isDisposed()) {
          throw new Error("Antigravity session compaction was cancelled.");
        }

        const resolvedCompactModels = resolveTurnModelAndEffort({
          deliveryModel: "",
          deliveryEffort: "",
          inheritedStickyModel: binding.model?.trim() || "",
          inheritedStickyEffort: binding.effort?.trim() || "",
          configModel: config.model,
          configEffort: config.effort,
          providerDefaults: deps.getProviderDefaults?.(),
        });

        await applySessionConfigOptions(client, activeSessionId, opened.sessionResult, {
          model: resolvedCompactModels.desiredModel,
          effort: resolvedCompactModels.desiredEffort,
        });

        if (cancelRequested || deps.isDisposed()) {
          throw new Error("Antigravity session compaction was cancelled.");
        }

        const result = await client.sessionPrompt(activeSessionId, "/compact");
        if (cancelRequested || result?.stopReason === "cancelled") {
          throw new Error("Antigravity session compaction was cancelled.");
        }
        if (result?.stopReason === "error" || result?.stopReason === "refusal") {
          throw new Error(
            `Antigravity session compaction failed (${result.stopReason}).`,
          );
        }
      } catch (err) {
        if (
          err instanceof Error &&
          /compaction|reopen|session|workspace|folder|directory|not found|enoent/i.test(
            err.message,
          )
        ) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Antigravity session compaction failed: ${detail}`);
      } finally {
        if (cancelGraceTimer) {
          clearTimeout(cancelGraceTimer);
          cancelGraceTimer = undefined;
        }
        if (lease && openedSessionId) {
          const sid = openedSessionId;
          openedSessionId = undefined;
          try {
            await lease.client.sessionClose(sid);
          } catch {
            // Best-effort session close on teardown.
          }
        }
        if (lease) {
          const l = lease;
          lease = undefined;
          l.release();
        }
        if (compactingSlots.get(key) === entry) {
          compactingSlots.delete(key);
        }
        resolveCompactDone();
        notify();
      }
      return;
    }

    throw new Error(`Unsupported session control action: ${String(action)}`);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function waitForCompaction(slotKey: string): Promise<void> {
    const active = compactingSlots.get(slotKey);
    if (active) {
      await active.promise.catch(() => {});
    }
  }

  async function cancelForAgent(agentKey: string): Promise<void> {
    const matching = Array.from(compactingSlots.values()).filter(
      (entry) => entry.agentKey === agentKey,
    );
    await Promise.all(matching.map((entry) => entry.cancel?.()));
    if (matching.length > 0) {
      notify();
    }
  }

  async function dispose(): Promise<void> {
    const all = Array.from(compactingSlots.values());
    await Promise.all(all.map((entry) => entry.cancel?.()));
    compactingSlots.clear();
    notify();
  }

  return {
    controls: {
      scope,
      state,
      run,
      subscribe,
    },
    notify,
    waitForCompaction,
    cancelForAgent,
    dispose,
  };
}
