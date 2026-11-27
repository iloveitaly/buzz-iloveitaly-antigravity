import type {
  AgentSessions,
  Context,
  Delivery,
  HarnessConversation,
  HarnessPrompt,
  SessionControls,
  StandaloneTurn,
  TurnResult,
} from "@buzz/author";
import {
  AcpBridgePool,
  applySessionConfigOptions,
  callWithMetaFallback,
  CANCEL_GRACE_TIMEOUT_MS,
  tryReopenSession,
  type AcpPromptResult,
  type AcpSessionResult,
  type FrontProcessLease,
} from "./acp-bridge.ts";
import { createTurnActivityTracker } from "./activity.ts";
import {
  createConversationBindingStore,
  type ConversationBindingStore,
} from "./bindings.ts";
import {
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  type AntigravityConfig,
} from "./config.ts";
import { startBuzzMcpSession, type BuzzMcpSession } from "./mcp-wrapper.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { AntigravityProviderDefaults } from "./provider.ts";
import { createSessionControls } from "./session-controls.ts";
import { executeStandaloneTurn } from "./standalone.ts";
import type { TranscriptStore } from "./transcript.tsx";
import {
  DESKTOP_HOST_UNAVAILABLE,
  isDesktopHost,
  resolveWorkspaceDir,
  slotKeyFor,
} from "./utils.ts";

export type TurnOutcome = Readonly<{
  ok: boolean;
  stopped?: boolean;
  error?: string;
}>;

export type RuntimeConfigChange = Readonly<{
  sandbox: boolean;
  workspace: string;
  includeDefaultCustomizations: boolean;
  minimalPrompt: boolean;
}>;

export type HarnessRunner = Readonly<{
  run(delivery: Delivery<AntigravityConfig>): Promise<void>;
  runOnce(turn: StandaloneTurn<AntigravityConfig>): Promise<TurnResult>;
  notifyRuntimeConfigSaved(
    agentKey: string,
    next: RuntimeConfigChange,
  ): Promise<void>;
  retire(agentKey: string): Promise<void>;
  dispose(): Promise<void>;
  readonly sessions: AgentSessions;
  readonly sessionControls: SessionControls<AntigravityConfig>;
  readonly bindings: ConversationBindingStore;
}>;

function extractTriggeringEventIds(delivery: Delivery<AntigravityConfig>): string[] {
  if (delivery.trigger.type === "mention") {
    return [delivery.trigger.event.id];
  }
  if ("id" in delivery.trigger && typeof delivery.trigger.id === "string") {
    return [delivery.trigger.id];
  }
  return [];
}

function formatTurnConfigSummary(
  config: AntigravityConfig,
  model: string,
  effort: string,
): string[] {
  const summary: string[] = [];
  if (model) summary.push(`model: ${model}`);
  if (effort) summary.push(`thinking: ${effort}`);
  summary.push(`scope: ${config.scope}`);
  summary.push(config.sandbox ? "sandbox: on" : "sandbox: off");
  if (config.minimalPrompt) summary.push("prompt: minimal");
  if (!config.includeDefaultCustomizations) {
    summary.push("customizations: workspace-only");
  }
  return summary;
}

type ActiveTurnCleanup = Readonly<{
  agentKey: string;
  cancel(): Promise<void>;
  closeMcp(): Promise<void>;
}>;

type SteerResult = "steered" | "ignored" | "closed";

type ActiveConversationTurn = {
  readonly agentKey: string;
  readonly conversationKey: string;
  readonly cwd: string;
  readonly sandbox: boolean;
  readonly includeDefaultCustomizations: boolean;
  readonly minimalPrompt: boolean;
  readonly model: string;
  readonly effort: string;
  phase: "starting" | "running" | "closing";
  readonly readyForSteer: Promise<void>;
  resolveReadyForSteer: () => void;
  readonly finished: Promise<void>;
  resolveFinished: () => void;
  steer?: (
    delivery: Delivery<AntigravityConfig>,
    conversation: HarnessConversation,
  ) => Promise<SteerResult>;
  cancel?: () => Promise<void>;
};

interface TurnSpec {
  readonly delivery: Delivery<AntigravityConfig>;
  readonly config: AntigravityConfig;
  readonly conversation: HarnessConversation;
  readonly cwd: string;
  readonly desiredModel: string;
  readonly desiredEffort: string;
  readonly runtimeConfigGeneration: number;
}

type QueuedDelivery = {
  readonly spec: TurnSpec;
  readonly resolveDone: (outcome: TurnOutcome) => void;
  cancelled: boolean;
  cleanupAbort: () => void;
};

type ConversationSlot = {
  readonly key: string;
  readonly agentKey: string;
  active?: ActiveConversationTurn;
  queue: QueuedDelivery[];
};

type StartTurnRequest = Readonly<{
  spec: TurnSpec;
  externalResolveDone?: (outcome: TurnOutcome) => void;
  alreadyAcknowledged?: boolean;
}>;

export function createHarnessRunner(
  ctx: Context,
  bridgePool = new AcpBridgePool(ctx.host),
  transcriptStore?: TranscriptStore,
  bindings = createConversationBindingStore(ctx.agents.storage),
  getProviderDefaults?: () => AntigravityProviderDefaults,
): HarnessRunner {
  const kit = ctx.agents.harness;
  const activeTurns = new Set<ActiveTurnCleanup>();
  const slots = new Map<string, ConversationSlot>();
  const bindingGenerations = new Map<string, number>();
  const agentRetireGenerations = new Map<string, number>();
  const runtimeConfigGenerations = new Map<string, number>();
  let disposed = false;

  function currentBindingGeneration(slotKey: string): number {
    return bindingGenerations.get(slotKey) ?? 0;
  }

  function invalidateBindingGeneration(slotKey: string): void {
    bindingGenerations.set(slotKey, currentBindingGeneration(slotKey) + 1);
  }

  function currentAgentRetireGeneration(agentKey: string): number {
    return agentRetireGenerations.get(agentKey) ?? 0;
  }

  function currentRuntimeConfigGeneration(agentKey: string): number {
    return runtimeConfigGenerations.get(agentKey) ?? 0;
  }

  function isRuntimeConfigStale(agentKey: string, admittedGeneration: number): boolean {
    return currentRuntimeConfigGeneration(agentKey) !== admittedGeneration;
  }

  async function notifyRuntimeConfigSaved(
    agentKey: string,
    next: RuntimeConfigChange,
  ): Promise<void> {
    runtimeConfigGenerations.set(agentKey, currentRuntimeConfigGeneration(agentKey) + 1);
    for (const slot of Array.from(slots.values())) {
      if (slot.agentKey !== agentKey) continue;
      for (let i = slot.queue.length - 1; i >= 0; i--) {
        const queued = slot.queue[i];
        const qCfg = queued.spec.config;
        if (
          qCfg.sandbox !== next.sandbox ||
          qCfg.workspace !== next.workspace ||
          qCfg.includeDefaultCustomizations !== next.includeDefaultCustomizations ||
          qCfg.minimalPrompt !== next.minimalPrompt
        ) {
          slot.queue.splice(i, 1);
          queued.cancelled = true;
          queued.cleanupAbort();
          queued.resolveDone({ ok: true, stopped: true });
        }
      }
      cleanupSlotIfEmpty(slot);
    }
    await bridgePool.recycle(agentKey);
  }

  async function interruptSlot(slotKey: string): Promise<void> {
    const slot = slots.get(slotKey);
    if (!slot) return;
    const queuedItems = slot.queue.splice(0, slot.queue.length);
    for (const q of queuedItems) {
      q.cancelled = true;
      q.cleanupAbort();
      q.resolveDone({ ok: true, stopped: true });
    }
    if (slot.active?.cancel) {
      await slot.active.cancel();
    }
    cleanupSlotIfEmpty(slot);
  }

  const sessionControlsRuntime = createSessionControls({
    ctx,
    bridgePool,
    bindings,
    isDisposed: () => disposed,
    isSlotActive: (slotKey) => {
      const slot = slots.get(slotKey);
      return slot?.active !== undefined || (slot?.queue.length ?? 0) > 0;
    },
    interruptSlot,
    invalidateBindingGeneration,
  });

  function getOrCreateSlot(agentKey: string, conversationKey: string): ConversationSlot {
    const key = slotKeyFor(agentKey, conversationKey);
    let slot = slots.get(key);
    if (!slot) {
      slot = { key, agentKey, queue: [] };
      slots.set(key, slot);
    }
    return slot;
  }

  function cleanupSlotIfEmpty(slot: ConversationSlot): void {
    if (!slot.active && slot.queue.length === 0 && slots.get(slot.key) === slot) {
      slots.delete(slot.key);
    }
  }

  async function drainQueue(slot: ConversationSlot): Promise<void> {
    while (!slot.active && slot.queue.length > 0) {
      const queued = slot.queue.shift()!;
      queued.cleanupAbort();
      if (
        queued.cancelled ||
        disposed ||
        queued.spec.delivery.signal.aborted ||
        isRuntimeConfigStale(
          queued.spec.delivery.agent.key,
          queued.spec.runtimeConfigGeneration,
        )
      ) {
        queued.resolveDone({ ok: true, stopped: true });
        continue;
      }
      if (!queued.spec.delivery.current()) {
        queued.spec.delivery.ignored?.();
        queued.resolveDone({ ok: true });
        continue;
      }

      try {
        await startTurn(slot, {
          spec: queued.spec,
          externalResolveDone: queued.resolveDone,
          alreadyAcknowledged: true,
        });
        if (slot.active) return;
      } catch (err) {
        queued.resolveDone({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    cleanupSlotIfEmpty(slot);
  }

  async function startTurn(
    slot: ConversationSlot,
    req: StartTurnRequest,
  ): Promise<void> {
    const { spec, externalResolveDone, alreadyAcknowledged } = req;
    const { delivery, config, conversation, cwd, desiredModel, desiredEffort } = spec;

    let resolveReadyForSteer!: () => void;
    const readyForSteer = new Promise<void>((resolve) => {
      resolveReadyForSteer = resolve;
    });

    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    let interruptRequested = false;
    let activeCancel: (() => Promise<void>) | undefined;
    const turnBindingGeneration = currentBindingGeneration(slot.key);
    const turnAgentRetireGeneration = currentAgentRetireGeneration(delivery.agent.key);

    const activeTurn: ActiveConversationTurn = {
      agentKey: delivery.agent.key,
      conversationKey: conversation.key,
      cwd,
      sandbox: config.sandbox,
      includeDefaultCustomizations: config.includeDefaultCustomizations,
      minimalPrompt: config.minimalPrompt,
      model: desiredModel,
      effort: desiredEffort,
      phase: "starting",
      readyForSteer,
      resolveReadyForSteer,
      finished,
      resolveFinished,
      cancel: async () => {
        interruptRequested = true;
        await activeCancel?.();
      },
    };

    slot.active = activeTurn;
    sessionControlsRuntime.notify();

    let activePrompt: HarnessPrompt | undefined;
    let mcpSession: BuzzMcpSession | undefined;
    let lease: FrontProcessLease | undefined;
    let sessionId: string | undefined;
    let unsubscribeUpdates: (() => void) | undefined;
    let unsubscribePermissions: (() => void) | undefined;
    let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let handedOff = false;

    const activeCleanup: ActiveTurnCleanup = {
      agentKey: delivery.agent.key,
      cancel: async () => {
        interruptRequested = true;
        if (mcpSession) {
          const s = mcpSession;
          mcpSession = undefined;
          void s.close();
        }
        await activeCancel?.();
      },
      closeMcp: () => {
        if (!mcpSession) return Promise.resolve();
        const s = mcpSession;
        mcpSession = undefined;
        return s.close();
      },
    };
    activeTurns.add(activeCleanup);

    const isPreHandoffAborted = (): boolean =>
      interruptRequested ||
      disposed ||
      delivery.signal.aborted ||
      currentAgentRetireGeneration(delivery.agent.key) !== turnAgentRetireGeneration ||
      isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration);

    const closeResources = async (): Promise<void> => {
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
      if (unsubscribeUpdates) {
        unsubscribeUpdates();
        unsubscribeUpdates = undefined;
      }
      if (unsubscribePermissions) {
        unsubscribePermissions();
        unsubscribePermissions = undefined;
      }
      if (lease && sessionId) {
        const sid = sessionId;
        sessionId = undefined;
        try {
          await lease.client.sessionClose(sid);
        } catch {
          // Best-effort session close on teardown.
        }
      }
      if (mcpSession) {
        const session = mcpSession;
        mcpSession = undefined;
        await session.close();
      }
      if (lease) {
        const l = lease;
        lease = undefined;
        l.release();
      }
    };

    const releaseSlotOnAbortOrFailure = (): void => {
      activeTurn.phase = "closing";
      activeTurns.delete(activeCleanup);
      if (slot.active === activeTurn) {
        slot.active = undefined;
      }
      sessionControlsRuntime.notify();
      activeTurn.resolveReadyForSteer();
      activeTurn.resolveFinished();
      if (!externalResolveDone) {
        void drainQueue(slot);
      }
    };

    try {
      const systemPrompt = await buildSystemPrompt(kit, delivery, {
        config,
        cwd,
        conversation,
      });

      const existingBinding = await bindings.get(delivery.agent.key, conversation.key);
      const canResume = existingBinding !== undefined && existingBinding.workspace === cwd;

      activePrompt = await kit.turnPrompt(
        delivery,
        conversation,
        canResume ? { cursor: existingBinding.cursor } : undefined,
      );

      if (isPreHandoffAborted() || !delivery.current()) {
        if (activePrompt) {
          activePrompt.restore();
          activePrompt = undefined;
        }
        await closeResources();
        if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) {
          delivery.workingUntil(Promise.resolve({ ok: true, stopped: true }));
        } else {
          delivery.ignored?.();
        }
        if (externalResolveDone) {
          externalResolveDone(
            interruptRequested ||
            delivery.signal.aborted ||
            isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration)
              ? { ok: true, stopped: true }
              : { ok: true },
          );
        }
        releaseSlotOnAbortOrFailure();
        return;
      }

      mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, conversation, {
        sandbox: config.sandbox,
      });
      const { tracker: mcpTracker, mcpServers } = mcpSession;

      if (isPreHandoffAborted() || !delivery.current()) {
        if (activePrompt) {
          activePrompt.restore();
          activePrompt = undefined;
        }
        await closeResources();
        if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) {
          delivery.workingUntil(Promise.resolve({ ok: true, stopped: true }));
        } else {
          delivery.ignored?.();
        }
        if (externalResolveDone) {
          externalResolveDone(
            interruptRequested ||
            delivery.signal.aborted ||
            isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration)
              ? { ok: true, stopped: true }
              : { ok: true },
          );
        }
        releaseSlotOnAbortOrFailure();
        return;
      }

      lease = await bridgePool.acquire(
        delivery.agent.key,
        config.sandbox,
        cwd,
        config.includeDefaultCustomizations,
      );
      const client = lease.client;

      let opened:
        | Readonly<{ sessionResult: AcpSessionResult; systemPromptAppliedViaMeta: boolean }>
        | undefined;
      let resumedSession = false;

      if (canResume && existingBinding) {
        opened = await tryReopenSession(client, {
          sessionId: existingBinding.sessionId,
          cwd,
          mcpServers,
          systemPrompt,
        });
        if (opened) {
          resumedSession = true;
        } else {
          if (activePrompt) {
            activePrompt.restore();
            activePrompt = undefined;
          }
          activePrompt = await kit.turnPrompt(delivery, conversation);
        }
      }

      if (!opened) {
        opened = await callWithMetaFallback(client, systemPrompt, (append) =>
          client.sessionNew({
            cwd,
            mcpServers,
            ...(append !== undefined ? { systemPromptAppend: append } : {}),
          }),
        );
      }

      const { sessionResult, systemPromptAppliedViaMeta } = opened;
      sessionId = sessionResult.sessionId;

      await applySessionConfigOptions(client, sessionId, sessionResult, {
        model: desiredModel,
        effort: desiredEffort,
      });

      if (isPreHandoffAborted() || !delivery.current()) {
        if (activePrompt) {
          activePrompt.restore();
          activePrompt = undefined;
        }
        await closeResources();
        if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) {
          delivery.workingUntil(Promise.resolve({ ok: true, stopped: true }));
        } else {
          delivery.ignored?.();
        }
        if (externalResolveDone) {
          externalResolveDone(
            interruptRequested ||
            delivery.signal.aborted ||
            isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration)
              ? { ok: true, stopped: true }
              : { ok: true },
          );
        }
        releaseSlotOnAbortOrFailure();
        return;
      }

      const prompt = activePrompt!;
      let currentDelivery = delivery;
      let currentConversation = conversation;
      let latestCursor = prompt.cursor;
      let hasMentionTrigger = delivery.trigger.type === "mention";

      const activity = createTurnActivityTracker({
        onStep: (tool, target) => currentDelivery.step?.(tool, target),
        onNamed: (title) => currentDelivery.named?.(title),
      });
      const turnTranscript = transcriptStore?.beginTurn({
        agentKey: delivery.agent.key,
        channelId: conversation.channel,
        threadRootId: conversation.root ?? null,
        source: delivery.trigger.type,
        triggeringEventIds: extractTriggeringEventIds(delivery),
        sessionId,
        newSession: !resumedSession,
        config: formatTurnConfigSummary(config, desiredModel, desiredEffort),
        systemPrompt,
        promptText: prompt.text,
        authorPubkey:
          delivery.trigger.type === "mention" ? delivery.trigger.event.pubkey : undefined,
      });
      unsubscribeUpdates = client.subscribeSession(sessionId, (update) => {
        activity.handleUpdate(update);
        turnTranscript?.handleUpdate(update);
      });
      unsubscribePermissions = client.subscribePermissions(sessionId, (decision) => {
        turnTranscript?.handlePermission(decision);
      });

      const effectivePromptText =
        !systemPromptAppliedViaMeta && systemPrompt
          ? `<system>\n${systemPrompt}\n</system>\n\n${prompt.text}`
          : prompt.text;

      let stopped = false;
      let cancelRequested = false;
      const currentSessionId = sessionId;

      const sendCancel = async (): Promise<void> => {
        if (cancelRequested) return;
        cancelRequested = true;
        stopped = true;
        if (mcpSession) {
          const s = mcpSession;
          mcpSession = undefined;
          void s.close();
        }
        try {
          await client.sessionCancel(currentSessionId);
        } catch {
          // Best-effort cancel.
        }
        if (!cancelGraceTimer) {
          cancelGraceTimer = setTimeout(() => {
            cancelGraceTimer = undefined;
            client.abortSessionPrompts(currentSessionId, "Turn cancelled");
          }, CANCEL_GRACE_TIMEOUT_MS);
        }
      };

      let detachCurrentAbort: (() => void) | undefined;
      const attachAbort = (targetDelivery: Delivery<AntigravityConfig>): void => {
        detachCurrentAbort?.();
        const onAbort = () => {
          void sendCancel();
        };
        targetDelivery.signal.addEventListener("abort", onAbort, { once: true });
        detachCurrentAbort = () => {
          targetDelivery.signal.removeEventListener("abort", onAbort);
        };
      };
      attachAbort(delivery);

      const doneResolvers: Array<(outcome: TurnOutcome) => void> = [];
      if (externalResolveDone) {
        doneResolvers.push(externalResolveDone);
      } else {
        const done = new Promise<TurnOutcome>((resolve) => {
          doneResolvers.push(resolve);
        });
        delivery.workingUntil(done);
      }

      if (!alreadyAcknowledged) {
        delivery.acknowledged?.();
      }
      delivery.interruptible?.(sendCancel);

      const inFlightPrompts = new Set<Promise<void>>();
      let latestPromptSeq = 0;
      let latestPromptCancelled = false;
      let lastStopReason: string | undefined;
      let promptError: unknown = undefined;

      const trackPrompt = (rpcPromise: Promise<AcpPromptResult>): void => {
        const seq = ++latestPromptSeq;
        latestPromptCancelled = false;
        const tracked = rpcPromise
          .then(
            (result) => {
              if (result?.stopReason) {
                lastStopReason = result.stopReason;
              }
              if (seq === latestPromptSeq) {
                latestPromptCancelled = result?.stopReason === "cancelled";
              }
            },
            (err) => {
              if (promptError === undefined) {
                promptError = err;
              }
            },
          )
          .finally(() => {
            inFlightPrompts.delete(tracked);
          });
        inFlightPrompts.add(tracked);
      };

      activeCancel = sendCancel;
      let steerChain: Promise<unknown> = Promise.resolve();
      activeTurn.steer = (steerDelivery, steerConversation): Promise<SteerResult> => {
        const runSteer = async (): Promise<SteerResult> => {
          if (activeTurn.phase !== "running" || stopped) {
            return "closed";
          }
          const steerPrompt = await kit.turnPrompt(steerDelivery, steerConversation, {
            cursor: latestCursor,
          });

          if (steerDelivery.signal.aborted || !steerDelivery.current()) {
            steerPrompt.restore();
            steerDelivery.ignored?.();
            return "ignored";
          }

          if (activeTurn.phase !== "running" || stopped) {
            steerPrompt.restore();
            return "closed";
          }

          const priorDelivery = currentDelivery;
          steerDelivery.acknowledged?.({ steering: true });
          priorDelivery.superseded?.();

          currentDelivery = steerDelivery;
          currentConversation = steerConversation;
          latestCursor = steerPrompt.cursor;
          if (steerDelivery.trigger.type === "mention") {
            hasMentionTrigger = true;
          }

          turnTranscript?.recordSteer({
            text: steerPrompt.text,
            authorPubkey:
              steerDelivery.trigger.type === "mention"
                ? steerDelivery.trigger.event.pubkey
                : undefined,
          });

          attachAbort(steerDelivery);
          steerDelivery.interruptible?.(sendCancel);

          const steerDone = new Promise<TurnOutcome>((resolve) => {
            doneResolvers.push(resolve);
          });
          steerDelivery.workingUntil(steerDone);

          mcpTracker.reset();
          activity.resetAssistantText();
          steerDelivery.accepted?.();
          trackPrompt(client.sessionPrompt(currentSessionId, steerPrompt.text));
          return "steered";
        };
        const next = steerChain.then(runSteer, runSteer);
        steerChain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      };

      handedOff = true;
      activeTurn.phase = "running";
      delivery.accepted?.();
      bindings.markActive(delivery.agent.key, conversation.key, {
        channelId: conversation.channel,
        ...(conversation.root ? { root: conversation.root } : {}),
        startedAt: Date.now(),
      });
      activeTurn.resolveReadyForSteer();

      trackPrompt(client.sessionPrompt(currentSessionId, effectivePromptText));

      void (async () => {
        let outcome: TurnOutcome = { ok: true };
        let fallbackReplyPosted: string | undefined;
        try {
          while (inFlightPrompts.size > 0) {
            const snapshot = Array.from(inFlightPrompts);
            await Promise.allSettled(snapshot);
          }

          activeTurn.phase = "closing";

          if (stopped || latestPromptCancelled) {
            outcome = { ok: true, stopped: true };
          } else if (promptError !== undefined) {
            outcome = {
              ok: false,
              error:
                promptError instanceof Error
                  ? promptError.message
                  : String(promptError),
            };
          } else {
            if (hasMentionTrigger && !mcpTracker.hasAnswered()) {
              const replyText = activity.getAssistantText().trim();
              if (replyText.length > 0) {
                await kit.reply(
                  currentDelivery.agent,
                  currentConversation,
                  replyText,
                );
                fallbackReplyPosted = replyText;
              }
            }
            outcome = { ok: true };
          }

          if (
            outcome.ok &&
            currentAgentRetireGeneration(delivery.agent.key) === turnAgentRetireGeneration &&
            currentBindingGeneration(slot.key) === turnBindingGeneration
          ) {
            await bindings.set(delivery.agent.key, conversation.key, {
              sessionId: currentSessionId,
              workspace: cwd,
              cursor: latestCursor,
              updatedAt: Date.now(),
              channelId: conversation.channel,
              ...(conversation.root ? { root: conversation.root } : {}),
            });
          }
        } catch (err) {
          activeTurn.phase = "closing";
          if (stopped) {
            outcome = { ok: true, stopped: true };
          } else {
            outcome = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        } finally {
          activeTurn.phase = "closing";
          detachCurrentAbort?.();
          activeTurns.delete(activeCleanup);
          bindings.markInactive(delivery.agent.key, conversation.key);
          if (turnTranscript) {
            try {
              await turnTranscript.finish({
                outcome: outcome.stopped
                  ? "stopped"
                  : outcome.ok
                    ? "completed"
                    : "error",
                stopReason: lastStopReason,
                error: outcome.error,
                fallbackReplyPosted,
              });
            } catch {
              // Best-effort transcript persistence on teardown.
            }
          }
          await closeResources();
          if (slot.active === activeTurn) {
            slot.active = undefined;
          }
          sessionControlsRuntime.notify();
          activeTurn.resolveReadyForSteer();
          activeTurn.resolveFinished();
          for (const resolve of doneResolvers) {
            resolve(outcome);
          }
          void drainQueue(slot);
        }
      })();
    } catch (err) {
      if (!handedOff) {
        if (activePrompt) {
          activePrompt.restore();
          activePrompt = undefined;
        }
        await closeResources();
        releaseSlotOnAbortOrFailure();
      }
      throw err;
    }
  }

  async function run(delivery: Delivery<AntigravityConfig>): Promise<void> {
    if (delivery.agent.protection) {
      throw new Error(PROTECTION_UNAVAILABLE);
    }

    const config = normalizeConfig(delivery.config);
    const conversation = await kit.conversation(delivery, config.scope);
    if (!conversation) {
      delivery.ignored?.();
      return;
    }

    if (delivery.signal.aborted || !delivery.current()) {
      delivery.ignored?.();
      return;
    }

    if (!isDesktopHost(ctx)) {
      throw new Error(DESKTOP_HOST_UNAVAILABLE);
    }

    const cwd = await resolveWorkspaceDir(ctx.host, config.workspace, { create: true });

    const providerDefaults = getProviderDefaults?.();
    const explicitModel = delivery.model?.trim() || config.model.trim();
    const desiredModel = explicitModel || providerDefaults?.model.trim() || "";
    const desiredEffort =
      delivery.effort?.trim() ||
      config.effort.trim() ||
      (!explicitModel || explicitModel === providerDefaults?.model.trim()
        ? providerDefaults?.effort.trim() || ""
        : "");
    const spec: TurnSpec = {
      delivery,
      config,
      conversation,
      cwd,
      desiredModel,
      desiredEffort,
      runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key),
    };

    const slotKey = slotKeyFor(delivery.agent.key, conversation.key);

    while (true) {
      await sessionControlsRuntime.waitForCompaction(slotKey);

      const slot = getOrCreateSlot(delivery.agent.key, conversation.key);

      if (delivery.signal.aborted || !delivery.current()) {
        delivery.ignored?.();
        cleanupSlotIfEmpty(slot);
        return;
      }

      const active = slot.active;
      if (!active && slot.queue.length === 0) {
        await startTurn(slot, { spec });
        return;
      }

      const canSteerActive =
        active !== undefined &&
        slot.queue.length === 0 &&
        active.model === desiredModel &&
        active.effort === desiredEffort &&
        active.sandbox === config.sandbox &&
        active.includeDefaultCustomizations === config.includeDefaultCustomizations &&
        active.minimalPrompt === config.minimalPrompt &&
        active.cwd === cwd;

      if (canSteerActive && active.phase === "starting") {
        await active.readyForSteer;
        continue;
      }

      if (canSteerActive && active.phase === "running" && active.steer) {
        const result = await active.steer(delivery, conversation);
        if (result === "steered" || result === "ignored") {
          return;
        }
        continue;
      }

      let resolveDone!: (outcome: TurnOutcome) => void;
      const done = new Promise<TurnOutcome>((resolve) => {
        resolveDone = resolve;
      });

      const queued: QueuedDelivery = {
        spec,
        resolveDone,
        cancelled: false,
        cleanupAbort: () => {},
      };

      const cancelQueued = async (): Promise<void> => {
        if (queued.cancelled) return;
        const liveSlot = slots.get(slotKey);
        if (!liveSlot) return;
        const idx = liveSlot.queue.indexOf(queued);
        if (idx === -1) return;
        liveSlot.queue.splice(idx, 1);
        queued.cancelled = true;
        queued.cleanupAbort();
        queued.resolveDone({ ok: true, stopped: true });
        cleanupSlotIfEmpty(liveSlot);
      };

      const onAbort = () => {
        void cancelQueued();
      };
      delivery.signal.addEventListener("abort", onAbort, { once: true });
      queued.cleanupAbort = () => {
        delivery.signal.removeEventListener("abort", onAbort);
      };

      delivery.acknowledged?.();
      delivery.interruptible?.(cancelQueued);
      delivery.workingUntil(done);

      slot.queue.push(queued);
      return;
    }
  }

  async function retire(agentKey: string): Promise<void> {
    agentRetireGenerations.set(agentKey, currentAgentRetireGeneration(agentKey) + 1);
    runtimeConfigGenerations.delete(agentKey);

    await sessionControlsRuntime.cancelForAgent(agentKey);
    const activeFinished: Promise<void>[] = [];
    for (const slot of Array.from(slots.values())) {
      if (slot.agentKey !== agentKey) continue;
      invalidateBindingGeneration(slot.key);
      const queuedItems = slot.queue.splice(0, slot.queue.length);
      for (const q of queuedItems) {
        q.cancelled = true;
        q.cleanupAbort();
        q.resolveDone({ ok: true, stopped: true });
      }
      if (slot.active) {
        activeFinished.push(slot.active.finished);
        if (slot.active.cancel) {
          await slot.active.cancel();
        }
      }
      cleanupSlotIfEmpty(slot);
    }
    for (const turn of Array.from(activeTurns)) {
      if (turn.agentKey === agentKey) {
        await turn.cancel();
        await turn.closeMcp();
      }
    }
    await bridgePool.retire(agentKey);
    if (activeFinished.length > 0) {
      await Promise.allSettled(activeFinished);
    }
    await bindings.clearAgent(agentKey);
    await transcriptStore?.retire(agentKey);
    sessionControlsRuntime.notify();
  }

  async function dispose(): Promise<void> {
    disposed = true;
    await sessionControlsRuntime.dispose();
    for (const slot of Array.from(slots.values())) {
      const queuedItems = slot.queue.splice(0, slot.queue.length);
      for (const q of queuedItems) {
        q.cancelled = true;
        q.cleanupAbort();
        q.resolveDone({ ok: true, stopped: true });
      }
    }
    slots.clear();

    const running = Array.from(activeTurns);
    activeTurns.clear();
    await Promise.all(
      running.map(async (turn) => {
        await turn.cancel();
        await turn.closeMcp();
      }),
    );
    transcriptStore?.dispose();
    await bridgePool.dispose();
  }

  async function runOnce(
    turn: StandaloneTurn<AntigravityConfig>,
  ): Promise<TurnResult> {
    return await executeStandaloneTurn(
      {
        ctx,
        bridgePool,
        transcriptStore,
        getProviderDefaults,
        isDisposed: () => disposed,
        registerActiveTurn: (entry) => {
          activeTurns.add(entry);
          return () => {
            activeTurns.delete(entry);
          };
        },
      },
      turn,
    );
  }

  return {
    run,
    runOnce,
    notifyRuntimeConfigSaved,
    retire,
    dispose,
    sessions: bindings.sessions,
    sessionControls: sessionControlsRuntime.controls,
    bindings,
  };
}
