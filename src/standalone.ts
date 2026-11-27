import type { Context, StandaloneTurn, TurnResult } from "@buzz/author";
import {
  applySessionConfigOptions,
  callWithMetaFallback,
  CANCEL_GRACE_TIMEOUT_MS,
  type AcpBridgePool,
  type FrontProcessLease,
} from "./acp-bridge.ts";
import { createTurnActivityTracker } from "./activity.ts";
import {
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  type AntigravityConfig,
} from "./config.ts";
import { startBuzzMcpSession, type BuzzMcpSession } from "./mcp-wrapper.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { AntigravityProviderDefaults } from "./provider.ts";
import type { TranscriptStore, TurnTranscriptSession } from "./transcript.tsx";
import {
  DESKTOP_HOST_UNAVAILABLE,
  DISPOSED_RUNTIME_ERROR,
  isDesktopHost,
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
  const { ctx, bridgePool, transcriptStore } = deps;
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

  const isAborted = (): boolean =>
    turn.signal.aborted || delivery.signal.aborted;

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
  const explicitModel = delivery.model?.trim() || config.model.trim();
  const desiredModel = explicitModel || providerDefaults?.model.trim() || "";
  const desiredEffort =
    delivery.effort?.trim() ||
    config.effort.trim() ||
    (!explicitModel || explicitModel === providerDefaults?.model.trim()
      ? providerDefaults?.effort.trim() || ""
      : "");

  let mcpSession: BuzzMcpSession | undefined;
  let lease: FrontProcessLease | undefined;
  let sessionId: string | undefined;
  let unsubscribeUpdates: (() => void) | undefined;
  let unsubscribePermissions: (() => void) | undefined;
  let unregisterActiveTurn: (() => void) | undefined;
  let detachAborts: (() => void) | undefined;
  let turnTranscript: TurnTranscriptSession | undefined;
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

    mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, undefined, {
      sandbox: config.sandbox,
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
      onStep: (tool, target) => delivery.step?.(tool, target),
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

    unsubscribeUpdates = client.subscribeSession(currentSessionId, (update) => {
      activity.handleUpdate(update);
      turnTranscript?.handleUpdate(update);
    });
    unsubscribePermissions = client.subscribePermissions(
      currentSessionId,
      (decision) => {
        turnTranscript?.handlePermission(decision);
      },
    );

    const onAbort = () => {
      void sendCancel();
    };
    const signals: AbortSignal[] =
      delivery.signal === turn.signal
        ? [turn.signal]
        : [turn.signal, delivery.signal];
    for (const sig of signals) {
      sig.addEventListener("abort", onAbort, { once: true });
    }
    detachAborts = () => {
      for (const sig of signals) {
        sig.removeEventListener("abort", onAbort);
      }
    };

    const effectivePromptText =
      !systemPromptAppliedViaMeta && systemPrompt
        ? `<system>\n${systemPrompt}\n</system>\n\n${standaloneText}`
        : standaloneText;

    const result = await client.sessionPrompt(currentSessionId, effectivePromptText);
    stopReason = result?.stopReason;

    if (cancelRequested || isAborted() || stopReason === "cancelled") {
      outcome = "stopped";
      return { ok: true };
    }

    outcome = "completed";
    return { ok: true };
  } catch (err) {
    if (cancelRequested || isAborted()) {
      outcome = "stopped";
      return { ok: true };
    }
    outcome = "error";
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
