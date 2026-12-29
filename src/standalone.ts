import type { Context, StandaloneTurn, TurnResult } from "@buzz/author";
import {
  applySessionConfigOptions,
  AUTH_REQUIRED_GUIDANCE,
  callWithMetaFallback,
  CANCEL_GRACE_TIMEOUT_MS,
  formatLimitStopError,
  isAuthRequiredError,
  type AcpBridgePool,
  type FrontProcessLease,
} from "./acp-bridge.ts";
import { createTurnActivityTracker } from "./activity.ts";
import {
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  resolveTurnModelAndEffort,
  type AntigravityConfig,
} from "./config.ts";
import { startBuzzMcpSession, type BuzzMcpSession, type McpToolCallEvent } from "./mcp-wrapper.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { AntigravityProviderDefaults } from "./provider.ts";
import type { TranscriptStore, TurnTranscriptSession } from "./transcript.tsx";
import { extractTokenUsage, type ExtractedTokenUsage, type UsageStore } from "./usage.ts";
import {
  DESKTOP_HOST_UNAVAILABLE,
  DISPOSED_RUNTIME_ERROR,
  isDesktopHost,
  isTimeoutAbort,
  resolveWorkspaceDir,
} from "./utils.ts";

export type StandaloneCleanupEntry = Readonly<{
  agentKey: string;
  cancel(): Promise<void>;
  closeMcp(): Promise<void>;
}>;

export type StandaloneTurnDeps = Readonly<{
  ctx: Context;
  bridgePool: AcpBridgePool;
  transcriptStore?: TranscriptStore;
  usageStore?: UsageStore;
  getProviderDefaults?: () => AntigravityProviderDefaults;
  isDisposed: () => boolean;
  registerActiveTurn: (entry: StandaloneCleanupEntry) => () => void;
}>;

function formatStandaloneConfigSummary(
  config: AntigravityConfig,
  model: string,
  effort: string,
): string[] {
  const summary: string[] = [];
  if (model) summary.push(`model: ${model}`);
  if (effort) summary.push(`thinking: ${effort}`);
  summary.push("scope: standalone");
  summary.push(config.sandbox ? "sandbox: on" : "sandbox: off");
  if (config.minimalPrompt) summary.push("prompt: minimal");
  if (!config.includeDefaultCustomizations) {
    summary.push("customizations: workspace-only");
  }
  return summary;
}

export async function executeStandaloneTurn(
  deps: StandaloneTurnDeps,
  turn: StandaloneTurn<AntigravityConfig>,
): Promise<TurnResult> {
  const { ctx, bridgePool, transcriptStore, usageStore } = deps;
  const delivery = turn.delivery;

  if (delivery.agent.protection) {
    return { ok: false, error: PROTECTION_UNAVAILABLE };
  }

  if (!isDesktopHost(ctx)) {
    return { ok: false, error: DESKTOP_HOST_UNAVAILABLE };
  }

  if (deps.isDisposed()) {
    return { ok: false, error: DISPOSED_RUNTIME_ERROR };
  }

  const isDeliveryHardAborted = (): boolean =>
    delivery.signal.aborted && !isTimeoutAbort(delivery.signal);
  const isAborted = (): boolean =>
    turn.signal.aborted || isDeliveryHardAborted();

  if (isAborted()) {
    return { ok: true };
  }

  let rawText: string | undefined;
  try {
    rawText = await turn.prompt();
  } catch (err) {
    if (isAborted()) {
      return { ok: true };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (isAborted()) {
    return { ok: true };
  }

  if (rawText === undefined || rawText.trim().length === 0) {
    return { ok: true };
  }

  const kit = ctx.agents.harness;
  const config = normalizeConfig(delivery.config);
  const providerDefaults = deps.getProviderDefaults?.();
  let routeModel: string | undefined;
  let routeEffort: string | undefined;
  if (!delivery.model?.trim() && typeof delivery.route === "function") {
    try {
      const pick = await delivery.route();
      routeModel = pick?.model;
      routeEffort = pick?.effort;
    } catch (err) {
      if (isAborted()) {
        return { ok: true };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const { desiredModel, desiredEffort } = resolveTurnModelAndEffort({
    deliveryModel: delivery.model?.trim() || "",
    deliveryEffort: delivery.effort?.trim() || "",
    routedModel: routeModel,
    routedEffort: routeEffort,
    inheritedStickyModel: "",
    inheritedStickyEffort: "",
    configModel: config.model,
    configEffort: config.effort,
    providerDefaults,
  });

  let mcpSession: BuzzMcpSession | undefined;
  let lease: FrontProcessLease | undefined;
  let sessionId: string | undefined;
  let unsubscribeUpdates: (() => void) | undefined;
  let unsubscribePermissions: (() => void) | undefined;
  let unregisterActiveTurn: (() => void) | undefined;
  let detachAborts: (() => void) | undefined;
  let turnTranscript: TurnTranscriptSession | undefined;
  let latestContextTokens: number | undefined;
  let latestUpdateUsage: ExtractedTokenUsage | undefined;
  let cancelRequested = false;
  let activeCancel: (() => Promise<void>) | undefined;
  let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let outcome: "completed" | "stopped" | "error" = "completed";
  let stopReason: string | undefined;
  let errorMessage: string | undefined;

  const sendCancel = async (): Promise<void> => {
    if (cancelRequested) return;
    cancelRequested = true;
    if (mcpSession) {
      const s = mcpSession;
      mcpSession = undefined;
      void s.close();
    }
    await activeCancel?.();
  };

  // Register ownership before any async preparation so retire/dispose always sees this turn.
  unregisterActiveTurn = deps.registerActiveTurn({
    agentKey: delivery.agent.key,
    cancel: sendCancel,
    closeMcp: () => {
      if (!mcpSession) return Promise.resolve();
      const s = mcpSession;
      mcpSession = undefined;
      return s.close();
    },
  });

  try {
    const cwd = await resolveWorkspaceDir(ctx.host, config.workspace, { create: true });

    if (cancelRequested || isAborted() || deps.isDisposed()) {
      return { ok: true };
    }

    const systemPrompt = await buildSystemPrompt(kit, delivery, {
      config,
      cwd,
    });

    if (cancelRequested || isAborted() || deps.isDisposed()) {
      return { ok: true };
    }

    const standaloneText = kit.standalonePrompt(delivery.agent, rawText);

    let mcpCallBuffer: McpToolCallEvent[] | undefined = [];
    let forwardMcpCall = (ev: McpToolCallEvent): void => {
      mcpCallBuffer?.push(ev);
    };

    mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, undefined, {
      sandbox: config.sandbox,
      contextTokens: () => latestContextTokens,
      onToolCall: (ev) => forwardMcpCall(ev),
    });
    if (cancelRequested || isAborted() || deps.isDisposed()) {
      return { ok: true };
    }
    const { mcpServers } = mcpSession;

    lease = await bridgePool.acquire(
      delivery.agent.key,
      config.sandbox,
      cwd,
      config.includeDefaultCustomizations,
    );
    if (cancelRequested || isAborted() || deps.isDisposed()) {
      return { ok: true };
    }
    const client = lease.client;

    const opened = await callWithMetaFallback(client, systemPrompt, (append) =>
      client.sessionNew({
        cwd,
        mcpServers,
        ...(append !== undefined ? { systemPromptAppend: append } : {}),
      }),
    );

    const { sessionResult, systemPromptAppliedViaMeta } = opened;
    sessionId = sessionResult.sessionId;
    const currentSessionId = sessionId;

    activeCancel = async () => {
      try {
        await client.sessionCancel(currentSessionId);
      } catch {
        // Best-effort cancel.
      }
      if (!cancelGraceTimer) {
        cancelGraceTimer = setTimeout(() => {
          cancelGraceTimer = undefined;
          client.abortSessionPrompts(currentSessionId, "Standalone turn cancelled");
        }, CANCEL_GRACE_TIMEOUT_MS);
      }
    };

    await applySessionConfigOptions(client, currentSessionId, sessionResult, {
      model: desiredModel,
      effort: desiredEffort,
    });

    if (cancelRequested || isAborted() || deps.isDisposed()) {
      return { ok: true };
    }

    const activity = createTurnActivityTracker({
      onStep: (tool, target, origin) => delivery.step?.(tool, target, origin),
      onNamed: (title) => delivery.named?.(title),
    });

    turnTranscript = transcriptStore?.beginTurn({
      agentKey: delivery.agent.key,
      channelId: delivery.channelId ?? null,
      threadRootId: null,
      source: delivery.trigger.type,
      triggeringEventIds:
        "id" in delivery.trigger && typeof delivery.trigger.id === "string"
          ? [delivery.trigger.id]
          : [],
      sessionId: currentSessionId,
      newSession: true,
      config: formatStandaloneConfigSummary(config, desiredModel, desiredEffort),
      systemPrompt,
      promptText: standaloneText,
    });
    if (turnTranscript) {
      const currentTranscript = turnTranscript;
      if (mcpCallBuffer && mcpCallBuffer.length > 0) {
        for (const buffered of mcpCallBuffer) {
          currentTranscript.recordMcpToolResult(buffered);
        }
      }
      mcpCallBuffer = undefined;
      forwardMcpCall = (ev) => currentTranscript.recordMcpToolResult(ev);
    } else {
      mcpCallBuffer = undefined;
      forwardMcpCall = () => {};
    }

    const reportedActionIds = new Set<string>();
    unsubscribeUpdates = client.subscribeSession(currentSessionId, (update) => {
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
      if (update.sessionUpdate === "tool_call") {
        const callId =
          typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
        if (callId && !reportedActionIds.has(callId)) {
          reportedActionIds.add(callId);
          delivery.action?.(callId);
        }
      }
      activity.handleUpdate(update);
      turnTranscript?.handleUpdate(update);
    });
    unsubscribePermissions = client.subscribePermissions(
      currentSessionId,
      (decision) => {
        turnTranscript?.handlePermission(decision);
      },
    );

    const onTurnAbort = () => {
      void sendCancel();
    };
    const onDeliveryAbort = () => {
      if (isTimeoutAbort(delivery.signal)) return;
      void sendCancel();
    };
    turn.signal.addEventListener("abort", onTurnAbort, { once: true });
    if (delivery.signal !== turn.signal) {
      delivery.signal.addEventListener("abort", onDeliveryAbort, { once: true });
    }
    detachAborts = () => {
      turn.signal.removeEventListener("abort", onTurnAbort);
      if (delivery.signal !== turn.signal) {
        delivery.signal.removeEventListener("abort", onDeliveryAbort);
      }
    };

    const effectivePromptText =
      !systemPromptAppliedViaMeta && systemPrompt
        ? `<system>\n${systemPrompt}\n</system>\n\n${standaloneText}`
        : standaloneText;

    const result = await client.sessionPrompt(currentSessionId, effectivePromptText);
    stopReason = result?.stopReason;

    const observedUsage = extractTokenUsage(result?.usage) ?? latestUpdateUsage;
    if (observedUsage && usageStore) {
      const title = activity.getTitle();
      await usageStore.record({
        agentKey: delivery.agent.key,
        sessionId: currentSessionId,
        model: desiredModel || sessionResult.models?.currentModelId || "antigravity",
        usage: observedUsage,
        ...(delivery.channelId ? { channelId: delivery.channelId } : {}),
        ...(title ? { title } : {}),
        wake: turn.key,
      });
    }

    if (cancelRequested || isAborted() || stopReason === "cancelled") {
      outcome = "stopped";
      return { ok: true };
    }

    const limitError = !mcpSession.tracker.hasAnswered()
      ? formatLimitStopError(stopReason)
      : undefined;
    if (limitError) {
      outcome = "error";
      errorMessage = limitError;
      return { ok: false, error: limitError };
    }

    outcome = "completed";
    return { ok: true };
  } catch (err) {
    if (cancelRequested || isAborted()) {
      outcome = "stopped";
      return { ok: true };
    }
    outcome = "error";
    if (isAuthRequiredError(err)) {
      void bridgePool.recycle(delivery.agent.key);
      errorMessage = AUTH_REQUIRED_GUIDANCE;
      return { ok: false, error: errorMessage, signedOut: true };
    }
    errorMessage = err instanceof Error ? err.message : String(err);
    return { ok: false, error: errorMessage };
  } finally {
    if (cancelGraceTimer) {
      clearTimeout(cancelGraceTimer);
      cancelGraceTimer = undefined;
    }
    detachAborts?.();
    unregisterActiveTurn?.();
    if (unsubscribeUpdates) {
      unsubscribeUpdates();
      unsubscribeUpdates = undefined;
    }
    if (unsubscribePermissions) {
      unsubscribePermissions();
      unsubscribePermissions = undefined;
    }
    if (turnTranscript) {
      try {
        await turnTranscript.finish({
          outcome,
          stopReason,
          error: errorMessage,
        });
      } catch {
        // Best-effort transcript persistence on teardown.
      }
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
  }
}
