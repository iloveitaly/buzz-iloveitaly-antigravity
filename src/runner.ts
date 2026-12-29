import type {
  AgentSessions,
  Context,
  Delivery,
  HarnessConversation,
  HarnessPrompt,
  RelayEvent,
  SessionControls,
  StandaloneTurn,
  TurnFolderErrorCode,
  TurnResult,
} from "@buzz/author";
import {
  AcpBridgePool,
  applySessionConfigOptions,
  AUTH_REQUIRED_GUIDANCE,
  callWithMetaFallback,
  CANCEL_GRACE_TIMEOUT_MS,
  formatLimitStopError,
  isAuthRequiredError,
  tryReopenSession,
  type AcpBridgeAcquireOptions,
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
  launchModelForConfig,
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  resolveTurnModelAndEffort,
  type AntigravityConfig,
} from "./config.ts";
import {
  startBuzzMcpSession,
  type BuzzMcpSession,
  type McpToolCallEvent,
} from "./mcp-wrapper.ts";
import {
  buildSystemPrompt,
  formatSteerPromptText,
  shouldQueueDelivery,
  stripQueuedMessagesFromTurnContext,
  stripQueuePrefixFromTurnPrompt,
  withReferencedSkills,
} from "./prompt.ts";
import type { AntigravityProviderDefaults } from "./provider.ts";
import { createSessionControls } from "./session-controls.ts";
import { executeStandaloneTurn } from "./standalone.ts";
import type { TranscriptStore } from "./transcript.tsx";
import { extractTokenUsage, type ExtractedTokenUsage, type UsageStore } from "./usage.ts";
import {
  DESKTOP_HOST_UNAVAILABLE,
  isDesktopHost,
  isTimeoutAbort,
  resolveConversationWorkspaces,
  resolveWorkspaceDir,
  slotKeyFor,
} from "./utils.ts";

export type TurnOutcome = Readonly<{
  ok: boolean;
  stopped?: boolean;
  error?: string;
  errorCode?: TurnFolderErrorCode;
  signedOut?: boolean;
  limitStop?: boolean;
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
  getConversationLabel(agentKey: string, conversationKey: string): string | undefined;
  hasWorkingAgentInThread(
    channelId: string,
    threadRootId: string,
    addressedPubkeys?: readonly string[],
  ): boolean;
  subscribeWorkState(listener: () => void): () => void;
  readonly sessions: AgentSessions;
  readonly sessionControls: SessionControls<AntigravityConfig>;
  readonly bindings: ConversationBindingStore;
}>;

function extractThreadRootFromEvent(event: RelayEvent): string | undefined {
  let positional: string | undefined;
  for (const tag of event.tags) {
    if (tag[0] !== "e" || !tag[1]) continue;
    if (tag[3] === "root") return tag[1];
    if (!positional && tag[3] !== "mention") {
      positional = tag[1];
    }
  }
  return positional;
}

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
  readonly agentPubkey: string;
  readonly conversationKey: string;
  readonly channelId: string;
  readonly threadRootId?: string;
  readonly cwd: string;
  readonly sandbox: boolean;
  readonly includeDefaultCustomizations: boolean;
  readonly minimalPrompt: boolean;
  model: string;
  effort: string;
  stickyModel: string;
  stickyEffort: string;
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
  readonly agentWorkspace: string;
  readonly hasConversationFolder: boolean;
  readonly isFolderFallback?: boolean;
  readonly stickyModel: string;
  readonly stickyEffort: string;
  readonly desiredModel: string;
  readonly desiredEffort: string;
  readonly runtimeConfigGeneration: number;
}

type QueuedDelivery = {
  readonly spec: TurnSpec;
  readonly resolveDone: (outcome: TurnOutcome) => void;
  cancelled: boolean;
  cleanupAbort: () => void;
  lastQueuePosition?: number;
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
  usageStore?: UsageStore,
  consumeQueuedNext?: (channelId: string, threadRootId: string) => boolean,
): HarnessRunner {
  const kit = ctx.agents.harness;
  const activeTurns = new Set<ActiveTurnCleanup>();
  const slots = new Map<string, ConversationSlot>();
  const workStateListeners = new Set<() => void>();
  const bindingGenerations = new Map<string, number>();
  const agentRetireGenerations = new Map<string, number>();
  const runtimeConfigGenerations = new Map<string, number>();
  let disposed = false;

  function notifyWorkState(): void {
    for (const listener of Array.from(workStateListeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners even if one throws.
      }
    }
  }

  function hasWorkingAgentInThread(
    channelId: string,
    threadRootId: string,
    addressedPubkeys?: readonly string[],
  ): boolean {
    if (!channelId || !threadRootId) return false;
    const addressed =
      addressedPubkeys && addressedPubkeys.length > 0 ? new Set(addressedPubkeys) : undefined;
    for (const slot of slots.values()) {
      const active = slot.active;
      if (!active || active.phase === "closing") continue;
      if (active.channelId !== channelId) continue;
      // Thread-scoped turns match their exact thread; channel-scoped turns
      // (threadRootId === undefined) handle follow-ups from any thread in the channel.
      if (active.threadRootId !== undefined && active.threadRootId !== threadRootId) {
        continue;
      }
      if (addressed && !addressed.has(active.agentPubkey)) {
        continue;
      }
      return true;
    }
    return false;
  }

  function subscribeWorkState(listener: () => void): () => void {
    workStateListeners.add(listener);
    return () => {
      workStateListeners.delete(listener);
    };
  }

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
      refreshQueuedSteps(slot);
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
    getProviderDefaults,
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

  function refreshQueuedSteps(slot: ConversationSlot): void {
    for (let i = 0; i < slot.queue.length; i++) {
      const item = slot.queue[i];
      const position = i + 1;
      if (!item.cancelled && item.lastQueuePosition !== position) {
        item.lastQueuePosition = position;
        item.spec.delivery.step?.(
          "Queued",
          position > 1 ? `#${position} in queue` : "waiting for current turn",
        );
      }
    }
  }

  async function drainQueue(slot: ConversationSlot): Promise<void> {
    while (!slot.active && slot.queue.length > 0) {
      const queued = slot.queue.shift()!;
      refreshQueuedSteps(slot);
      queued.cleanupAbort();
      if (
        queued.cancelled ||
        disposed ||
        (queued.spec.delivery.signal.aborted &&
          !isTimeoutAbort(queued.spec.delivery.signal)) ||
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
        if (isAuthRequiredError(err)) {
          queued.resolveDone({
            ok: false,
            error: AUTH_REQUIRED_GUIDANCE,
            signedOut: true,
          });
        } else {
          queued.resolveDone({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    cleanupSlotIfEmpty(slot);
  }

  async function startTurn(
    slot: ConversationSlot,
    req: StartTurnRequest,
  ): Promise<void> {
    const { spec, externalResolveDone, alreadyAcknowledged } = req;
    const {
      delivery,
      config,
      conversation,
      cwd,
      agentWorkspace,
      hasConversationFolder,
      stickyModel,
      stickyEffort,
    } = spec;
    let effectiveDesiredModel = spec.desiredModel;
    let effectiveDesiredEffort = spec.desiredEffort;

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
      agentPubkey: delivery.agent.pubkey,
      conversationKey: conversation.key,
      channelId: conversation.channel,
      ...(conversation.root ? { threadRootId: conversation.root } : {}),
      cwd,
      sandbox: config.sandbox,
      includeDefaultCustomizations: config.includeDefaultCustomizations,
      minimalPrompt: config.minimalPrompt,
      model: effectiveDesiredModel,
      effort: effectiveDesiredEffort,
      stickyModel,
      stickyEffort,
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
    notifyWorkState();
    if (alreadyAcknowledged) {
      delivery.step?.("Starting");
    }
    bindings.markActive(delivery.agent.key, conversation.key, {
      channelId: conversation.channel,
      ...(conversation.root ? { root: conversation.root } : {}),
      ...(conversation.where ? { where: conversation.where } : {}),
      startedAt: Date.now(),
    });
    sessionControlsRuntime.notify();

    let activePrompt: HarnessPrompt | undefined;
    let mcpSession: BuzzMcpSession | undefined;
    let lease: FrontProcessLease | undefined;
    let sessionId: string | undefined;
    let unsubscribeUpdates: (() => void) | undefined;
    let unsubscribePermissions: (() => void) | undefined;
    let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let handedOff = false;
    let mcpCallBuffer: McpToolCallEvent[] | undefined = [];
    let onFinalToolCall: ((ev: McpToolCallEvent) => void) | undefined;
    let forwardMcpCall = (ev: McpToolCallEvent): void => {
      mcpCallBuffer?.push(ev);
      onFinalToolCall?.(ev);
    };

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
      (delivery.signal.aborted &&
        !(alreadyAcknowledged && isTimeoutAbort(delivery.signal))) ||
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
      bindings.markInactive(delivery.agent.key, conversation.key);
      if (slot.active === activeTurn) {
        slot.active = undefined;
      }
      sessionControlsRuntime.notify();
      notifyWorkState();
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
        workspace: agentWorkspace,
        conversation,
      });

      const existingBinding = await bindings.get(delivery.agent.key, conversation.key);
      const canResume =
        !spec.isFolderFallback &&
        existingBinding !== undefined &&
        existingBinding.workspace === cwd;
      let latestContextTokens: number | undefined = canResume
        ? existingBinding?.contextTokens
        : undefined;

      if (!delivery.model?.trim() && typeof delivery.route === "function") {
        const routePick = await delivery.route();
        if (routePick) {
          const rerouted = resolveTurnModelAndEffort({
            deliveryModel: delivery.model?.trim() || "",
            deliveryEffort: delivery.effort?.trim() || "",
            routedModel: routePick.model,
            routedEffort: routePick.effort,
            inheritedStickyModel: stickyModel,
            inheritedStickyEffort: stickyEffort,
            configModel: launchModelForConfig(config.model),
            configEffort: config.effort.trim(),
            providerDefaults: getProviderDefaults?.(),
          });
          effectiveDesiredModel = rerouted.desiredModel;
          effectiveDesiredEffort = rerouted.desiredEffort;
          activeTurn.model = effectiveDesiredModel;
          activeTurn.effort = effectiveDesiredEffort;
        }
      }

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
        contextTokens: () => latestContextTokens,
        onToolCall: (ev) => forwardMcpCall(ev),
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

      const acquireOptions: AcpBridgeAcquireOptions = {
        ...(hasConversationFolder && agentWorkspace !== cwd
          ? { homeWorkspace: agentWorkspace, additionalDirs: [agentWorkspace] }
          : {}),
        ...(delivery.trigger.type === "mention"
          ? { makeRoom: { signal: delivery.signal } }
          : {}),
      };
      lease = await bridgePool.acquire(
        delivery.agent.key,
        config.sandbox,
        cwd,
        config.includeDefaultCustomizations,
        Object.keys(acquireOptions).length > 0 ? acquireOptions : undefined,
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
        model: effectiveDesiredModel,
        effort: effectiveDesiredEffort,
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
      const initialPromptText = withReferencedSkills(
        stripQueuePrefixFromTurnPrompt(prompt.text),
        delivery,
      );
      let currentDelivery = delivery;
      let currentConversation = conversation;
      let latestCursor = prompt.cursor;
      let hasMentionTrigger = delivery.trigger.type === "mention";

      const activity = createTurnActivityTracker({
        onStep: (tool, target, origin) => currentDelivery.step?.(tool, target, origin),
        onNamed: (title) => currentDelivery.named?.(title),
      });
      const turnTranscript = transcriptStore?.beginTurn({
        agentKey: delivery.agent.key,
        channelId: conversation.channel,
        threadRootId: conversation.root ?? null,
        ...(conversation.where ? { where: conversation.where } : {}),
        source: delivery.trigger.type,
        triggeringEventIds: extractTriggeringEventIds(delivery),
        sessionId,
        newSession: !resumedSession,
        config: formatTurnConfigSummary(
          config,
          effectiveDesiredModel,
          effectiveDesiredEffort,
        ),
        systemPrompt,
        promptText: initialPromptText,
        authorPubkey:
          delivery.trigger.type === "mention" ? delivery.trigger.event.pubkey : undefined,
      });
      if (turnTranscript) {
        if (mcpCallBuffer && mcpCallBuffer.length > 0) {
          for (const buffered of mcpCallBuffer) {
            turnTranscript.recordMcpToolResult(buffered);
          }
        }
        mcpCallBuffer = undefined;
        forwardMcpCall = (ev) => {
          turnTranscript.recordMcpToolResult(ev);
          onFinalToolCall?.(ev);
        };
      } else {
        mcpCallBuffer = undefined;
        forwardMcpCall = (ev) => {
          onFinalToolCall?.(ev);
        };
      }
      let stopped = false;
      let cancelRequested = false;
      let pendingFinalToolCallId: string | undefined;
      let endedByFinalSend = false;
      const currentSessionId = sessionId;
      let actionCorrelated = true;
      const reportedActionIds = new Set<string>();
      let latestUpdateUsage: ExtractedTokenUsage | undefined;
      unsubscribeUpdates = client.subscribeSession(sessionId, (update) => {
        if (
          pendingFinalToolCallId &&
          !stopped &&
          !cancelRequested &&
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === pendingFinalToolCallId &&
          (update.status === "completed" || update.status === "failed")
        ) {
          pendingFinalToolCallId = undefined;
          endedByFinalSend = true;
          void client.sessionCancel(currentSessionId).catch(() => {
            // Best-effort cancel after final send completed.
          });
        }
        if (update.sessionUpdate === "usage_update") {
          if (
            typeof update.used === "number" &&
            Number.isFinite(update.used) &&
            update.used >= 0
          ) {
            latestContextTokens = update.used;
          }
          const extracted = extractTokenUsage(update);
          if (extracted) {
            latestUpdateUsage = extracted;
          }
        }
        if (actionCorrelated && update.sessionUpdate === "tool_call") {
          const callId =
            typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
          if (callId && !reportedActionIds.has(callId)) {
            reportedActionIds.add(callId);
            currentDelivery.action?.(callId);
          }
        }
        activity.handleUpdate(update);
        turnTranscript?.handleUpdate(update);
      });
      unsubscribePermissions = client.subscribePermissions(sessionId, (decision) => {
        turnTranscript?.handlePermission(decision);
      });

      const effectivePromptText =
        !systemPromptAppliedViaMeta && systemPrompt
          ? `<system>\n${systemPrompt}\n</system>\n\n${initialPromptText}`
          : initialPromptText;

      const sendCancel = async (): Promise<void> => {
        if (cancelRequested) return;
        cancelRequested = true;
        stopped = true;
        pendingFinalToolCallId = undefined;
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
          if (isTimeoutAbort(targetDelivery.signal)) return;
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

      onFinalToolCall = (ev) => {
        if (
          ev.succeeded &&
          ev.isFinal &&
          ev.toolCallId &&
          !stopped &&
          !cancelRequested &&
          slot.queue.length === 0 &&
          inFlightPrompts.size === 1
        ) {
          pendingFinalToolCallId = ev.toolCallId;
        }
      };

      const trackPrompt = (rpcPromise: Promise<AcpPromptResult>): void => {
        const seq = ++latestPromptSeq;
        latestPromptCancelled = false;
        promptError = undefined;
        const tracked = rpcPromise
          .then(
            (result) => {
              if (result?.stopReason) {
                lastStopReason = result.stopReason;
              }
              if (seq === latestPromptSeq) {
                latestPromptCancelled = result?.stopReason === "cancelled";
                promptError = undefined;
              }
              const observedUsage = extractTokenUsage(result?.usage) ?? latestUpdateUsage;
              latestUpdateUsage = undefined;
              if (
                observedUsage &&
                usageStore &&
                currentAgentRetireGeneration(delivery.agent.key) === turnAgentRetireGeneration
              ) {
                const title = activity.getTitle();
                return usageStore.record({
                  agentKey: delivery.agent.key,
                  sessionId: currentSessionId,
                  model:
                    activeTurn.model ||
                    sessionResult.models?.currentModelId ||
                    "antigravity",
                  usage: observedUsage,
                  channelId: currentConversation.channel,
                  ...(currentConversation.root ? { root: currentConversation.root } : {}),
                  ...(title ? { title } : {}),
                });
              }
              return undefined;
            },
            (err) => {
              if (seq === latestPromptSeq) {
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
          const steerModel = steerDelivery.model?.trim() || "";
          const steerEffort = steerDelivery.effort?.trim() || "";
          if (steerModel) {
            if (steerModel !== activeTurn.stickyModel && !steerEffort) {
              activeTurn.stickyEffort = "";
            }
            activeTurn.stickyModel = steerModel;
          }
          if (steerEffort) {
            activeTurn.stickyEffort = steerEffort;
          }
          if (steerDelivery.trigger.type === "mention") {
            hasMentionTrigger = true;
          }

          const queuedEventIds = new Set<string>();
          for (const queuedItem of slot.queue) {
            if (
              queuedItem.spec.delivery.trigger.type === "mention" &&
              queuedItem.spec.delivery.trigger.event.id
            ) {
              queuedEventIds.add(queuedItem.spec.delivery.trigger.event.id);
            }
          }
          const cleanedSteerPromptText = stripQueuedMessagesFromTurnContext(
            steerPrompt.text,
            queuedEventIds,
          );
          const steerPromptText = formatSteerPromptText(
            withReferencedSkills(cleanedSteerPromptText, steerDelivery),
          );
          turnTranscript?.recordSteer({
            text: steerPromptText,
            triggeringEventIds: extractTriggeringEventIds(steerDelivery),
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

          actionCorrelated = false;
          pendingFinalToolCallId = undefined;
          endedByFinalSend = false;
          mcpTracker.reset();
          activity.resetAssistantText();
          activity.resetLastStep();
          steerDelivery.step?.("Steering");
          steerDelivery.accepted?.();
          trackPrompt(client.sessionPrompt(currentSessionId, steerPromptText));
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
      activeTurn.resolveReadyForSteer();

      trackPrompt(client.sessionPrompt(currentSessionId, effectivePromptText));

      void (async () => {
        let outcome: TurnOutcome = { ok: true };
        let fallbackReplyPosted: string | undefined;
        let fallbackReplyMessageId: string | undefined;
        try {
          while (inFlightPrompts.size > 0) {
            const snapshot = Array.from(inFlightPrompts);
            await Promise.allSettled(snapshot);
          }

          activeTurn.phase = "closing";

          if (stopped || (latestPromptCancelled && !endedByFinalSend)) {
            outcome = { ok: true, stopped: true };
          } else if (promptError !== undefined) {
            if (isAuthRequiredError(promptError)) {
              void bridgePool.recycle(delivery.agent.key);
              outcome = {
                ok: false,
                error: AUTH_REQUIRED_GUIDANCE,
                signedOut: true,
              };
            } else {
              outcome = {
                ok: false,
                error:
                  promptError instanceof Error
                    ? promptError.message
                    : String(promptError),
              };
            }
          } else {
            const limitError = !mcpTracker.hasAnswered()
              ? formatLimitStopError(lastStopReason)
              : undefined;
            if (limitError) {
              outcome = {
                ok: false,
                error: limitError,
                limitStop: true,
              };
            } else {
              if (hasMentionTrigger && !mcpTracker.hasAnswered()) {
                const replyText = activity.getAssistantText().trim();
                if (replyText.length > 0) {
                  const agentProxy = new Proxy(currentDelivery.agent, {
                    get(target, prop) {
                      if (prop === "publish") {
                        return async (...args: Parameters<typeof target.publish>) => {
                          const ev = await target.publish(...args);
                          if (ev && typeof ev.id === "string" && /^[0-9a-f]{64}$/.test(ev.id)) {
                            fallbackReplyMessageId = ev.id;
                          }
                          return ev;
                        };
                      }
                      const val = Reflect.get(target, prop, target);
                      return typeof val === "function" ? val.bind(target) : val;
                    },
                  });
                  await kit.reply(
                    agentProxy,
                    currentConversation,
                    replyText,
                  );
                  fallbackReplyPosted = replyText;
                }
              }
              outcome = { ok: true };
            }
          }

          if (
            outcome.ok &&
            !spec.isFolderFallback &&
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
              ...(conversation.where ? { where: conversation.where } : {}),
              ...(activeTurn.stickyModel ? { model: activeTurn.stickyModel } : {}),
              ...(activeTurn.stickyEffort ? { effort: activeTurn.stickyEffort } : {}),
              ...(latestContextTokens !== undefined ? { contextTokens: latestContextTokens } : {}),
            });
          }
        } catch (err) {
          activeTurn.phase = "closing";
          if (stopped) {
            outcome = { ok: true, stopped: true };
          } else if (isAuthRequiredError(err)) {
            void bridgePool.recycle(delivery.agent.key);
            outcome = {
              ok: false,
              error: AUTH_REQUIRED_GUIDANCE,
              signedOut: true,
            };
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
                fallbackReplyMessageId,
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
          notifyWorkState();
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
        if (isAuthRequiredError(err)) {
          await bridgePool.recycle(delivery.agent.key);
        }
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

    const place = {
      channelId: conversation.channel,
      ...(conversation.root ? { root: conversation.root } : {}),
    };
    let cwd: string;
    let agentWorkspace: string;
    let hasConversationFolder: boolean;
    let disableSteer = false;
    let isFolderFallback = false;

    const assignedFolder =
      typeof ctx.agents.conversationFolder === "function"
        ? ctx.agents.conversationFolder(delivery.agent.key, place)?.trim() || undefined
        : undefined;

    const folderFallback =
      typeof kit.resolveConversationFolder === "function" &&
      typeof ctx.host?.probeDirectory === "function"
        ? await kit.resolveConversationFolder(delivery, conversation, {
            ...(assignedFolder ? { assigned: assignedFolder } : {}),
            workspace: config.workspace,
            probe: (targetPath) => ctx.host.probeDirectory!(targetPath),
          })
        : undefined;

    if (folderFallback !== undefined) {
      disableSteer = true;
      if (folderFallback.folder) {
        if (folderFallback.folder.fallback) {
          cwd = folderFallback.folder.cwd;
          agentWorkspace = folderFallback.folder.cwd;
          hasConversationFolder = false;
          isFolderFallback = true;
        } else {
          cwd = folderFallback.folder.cwd;
          agentWorkspace = await resolveWorkspaceDir(
            ctx.host,
            folderFallback.folder.home ?? config.workspace,
            { create: true },
          );
          hasConversationFolder = true;
        }
      } else {
        const resolved = await resolveConversationWorkspaces(
          ctx,
          delivery.agent.key,
          place,
          config.workspace,
        );
        cwd = resolved.cwd;
        agentWorkspace = resolved.agentWorkspace;
        hasConversationFolder = resolved.hasConversationFolder;
      }
    } else {
      const resolved = await resolveConversationWorkspaces(
        ctx,
        delivery.agent.key,
        place,
        config.workspace,
      );
      cwd = resolved.cwd;
      agentWorkspace = resolved.agentWorkspace;
      hasConversationFolder = resolved.hasConversationFolder;
    }

    const providerDefaults = getProviderDefaults?.();
    const deliveryModel = delivery.model?.trim() || "";
    const deliveryEffort = delivery.effort?.trim() || "";
    const configModel = launchModelForConfig(config.model);
    const configEffort = configModel ? config.effort.trim() : "";

    const slotKey = slotKeyFor(delivery.agent.key, conversation.key);
    const isOwnerMention =
      delivery.trigger.type === "mention" &&
      delivery.trigger.event.pubkey === delivery.agent.owner;
    const deliveryThreadRootId =
      conversation.root ??
      (delivery.trigger.type === "mention"
        ? extractThreadRootFromEvent(delivery.trigger.event)
        : undefined);
    let consumedQueueToggle = false;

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
        if (isOwnerMention && deliveryThreadRootId && !consumedQueueToggle) {
          consumedQueueToggle = true;
          consumeQueuedNext?.(conversation.channel, deliveryThreadRootId);
        }
        const existing = await bindings.get(delivery.agent.key, conversation.key);
        if (delivery.signal.aborted || !delivery.current()) {
          delivery.ignored?.();
          cleanupSlotIfEmpty(slot);
          return;
        }
        if (slot.active || slot.queue.length > 0) {
          continue;
        }
        const inheritedStickyModel =
          existing && existing.workspace === cwd ? existing.model?.trim() || "" : "";
        const inheritedStickyEffort =
          existing && existing.workspace === cwd ? existing.effort?.trim() || "" : "";
        const resolvedModels = resolveTurnModelAndEffort({
          deliveryModel,
          deliveryEffort,
          inheritedStickyModel,
          inheritedStickyEffort,
          configModel,
          configEffort,
          providerDefaults,
        });
        const spec: TurnSpec = {
          delivery,
          config,
          conversation,
          cwd,
          agentWorkspace,
          hasConversationFolder,
          ...(isFolderFallback ? { isFolderFallback: true } : {}),
          stickyModel: resolvedModels.stickyModel,
          stickyEffort: resolvedModels.stickyEffort,
          desiredModel: resolvedModels.desiredModel,
          desiredEffort: resolvedModels.desiredEffort,
          runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key),
        };
        await startTurn(slot, { spec });
        return;
      }

      if (isOwnerMention && deliveryThreadRootId && !consumedQueueToggle) {
        consumedQueueToggle =
          consumeQueuedNext?.(conversation.channel, deliveryThreadRootId) === true;
      }

      const forceQueue =
        disableSteer || consumedQueueToggle || shouldQueueDelivery(delivery);
      const routeSteerMatches =
        typeof delivery.route === "function" && !deliveryModel && !deliveryEffort;

      // Evaluate steering compatibility against the currently active turn (not any
      // queued follow-ups waiting behind it) so un-queued messages continue to steer
      // even when earlier messages were explicitly queued with Ctrl+Q or /queue.
      const activeStickyModel = active && active.cwd === cwd ? active.stickyModel : "";
      const activeStickyEffort = active && active.cwd === cwd ? active.stickyEffort : "";
      const steerModels = resolveTurnModelAndEffort({
        deliveryModel,
        deliveryEffort,
        inheritedStickyModel: activeStickyModel,
        inheritedStickyEffort: activeStickyEffort,
        configModel,
        configEffort,
        providerDefaults,
      });
      const canSteerActive =
        !forceQueue &&
        active !== undefined &&
        (routeSteerMatches ||
          (active.model === steerModels.desiredModel &&
            active.effort === steerModels.desiredEffort)) &&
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

      let queueStickyModel = "";
      let queueStickyEffort = "";
      if (slot.queue.length > 0) {
        const lastQueued = slot.queue[slot.queue.length - 1];
        if (lastQueued.spec.cwd === cwd) {
          queueStickyModel = lastQueued.spec.stickyModel;
          queueStickyEffort = lastQueued.spec.stickyEffort;
        }
      } else if (active && active.cwd === cwd) {
        queueStickyModel = active.stickyModel;
        queueStickyEffort = active.stickyEffort;
      }

      const queuedModels = resolveTurnModelAndEffort({
        deliveryModel,
        deliveryEffort,
        inheritedStickyModel: queueStickyModel,
        inheritedStickyEffort: queueStickyEffort,
        configModel,
        configEffort,
        providerDefaults,
      });

      const spec: TurnSpec = {
        delivery,
        config,
        conversation,
        cwd,
        agentWorkspace,
        hasConversationFolder,
        ...(isFolderFallback ? { isFolderFallback: true } : {}),
        stickyModel: queuedModels.stickyModel,
        stickyEffort: queuedModels.stickyEffort,
        desiredModel: queuedModels.desiredModel,
        desiredEffort: queuedModels.desiredEffort,
        runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key),
      };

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
        refreshQueuedSteps(liveSlot);
        cleanupSlotIfEmpty(liveSlot);
      };

      const onAbort = () => {
        if (isTimeoutAbort(delivery.signal)) return;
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
      refreshQueuedSteps(slot);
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
    await usageStore?.clearAgent(agentKey);
    sessionControlsRuntime.notify();
    notifyWorkState();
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
    workStateListeners.clear();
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
        usageStore,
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
    getConversationLabel: bindings.getConversationLabel,
    hasWorkingAgentInThread,
    subscribeWorkState,
    sessions: bindings.sessions,
    sessionControls: sessionControlsRuntime.controls,
    bindings,
  };
}
