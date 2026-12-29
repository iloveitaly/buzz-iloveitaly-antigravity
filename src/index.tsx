import type { Context } from "@buzz/author";
import { AcpBridgePool } from "./acp-bridge.ts";
import {
  adoptCarry,
  applySyncedSettings,
  carryConfig,
  DEFAULT_CONFIG,
  describeMigration,
  formatAgentSummary,
  HANDOVER_TIMEOUT_MS,
  MIGRATION_WARNING,
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  readAntigravityModelSettings,
  SETTINGS_PROPOSAL_SUPPORT,
  SKILL_FOLDERS,
  SYNCED_SETTINGS_SCHEMA,
  type AntigravityConfig,
} from "./config.ts";
import { createAntigravityProvider } from "./provider.ts";
import { createQueueToggleStore, registerQueueToggle } from "./queue-toggle.tsx";
import { createHarnessRunner } from "./runner.ts";
import { ANTIGRAVITY_AGENT_TYPE, registerSopsCompletion } from "./sops-completion.ts";
import { createActivityTab, createTranscriptStore } from "./transcript.tsx";
import { createAntigravityUi } from "./ui.tsx";
import { createUsageStore } from "./usage.ts";
import { resolveWorkspaceDir, validateWorkspaceRelativePath } from "./utils.ts";

export const inject = ["react", "agents", "host", "conversation"] as const;

export function apply(ctx: Context): void {
  const React = ctx.react;
  const bridgePool = new AcpBridgePool(ctx.host);
  const transcriptStore = createTranscriptStore(ctx.agents.storage);
  const usageStore = createUsageStore(ctx.agents.storage);
  const providerRuntime = createAntigravityProvider(ctx);
  const queueToggleStore = createQueueToggleStore();
  const runner = createHarnessRunner(
    ctx,
    bridgePool,
    transcriptStore,
    undefined,
    providerRuntime.getDefaults,
    usageStore,
    (channelId, threadRootId) => queueToggleStore.consume(channelId, threadRootId),
  );
  const queueToggle = registerQueueToggle(ctx, {
    store: queueToggleStore,
    hasWorkingAgentInThread: runner.hasWorkingAgentInThread,
    subscribeWorkState: runner.subscribeWorkState,
  });
  const uiViews = createAntigravityUi({
    ctx,
    provider: providerRuntime.provider,
    ensureChecked: providerRuntime.ensureChecked,
    getVersionText: providerRuntime.getVersionText,
    getDefaults: providerRuntime.getDefaults,
    saveDefaults: providerRuntime.saveDefaults,
    subscribeDefaults: providerRuntime.subscribeDefaults,
    models: providerRuntime.models,
    onRuntimeConfigChanged: (agentKey, next) =>
      runner.notifyRuntimeConfigSaved(agentKey, next),
  });
  const sopsCompletion = registerSopsCompletion(ctx);

  if (typeof ctx.conversation?.registerDetailsPolicy === "function") {
    ctx.conversation.registerDetailsPolicy({
      id: "antigravity-details",
      title: "Antigravity replies",
      opensByDefault: (message) => {
        if (message.audience !== "details") return undefined;
        const author = ctx.agents.find(message.authorId);
        return author?.type === ANTIGRAVITY_AGENT_TYPE ? true : undefined;
      },
    });
  }

  const unregisterProcessLimit = ctx.host.onProcessLimit?.(() =>
    bridgePool.stopIdlest(),
  );

  ctx.effect(
    () => () => {
      unregisterProcessLimit?.();
      queueToggle.dispose();
      sopsCompletion.dispose();
      uiViews.dispose();
      return Promise.all([runner.dispose(), providerRuntime.dispose()]).then(() => undefined);
    },
    "antigravity-runtime",
  );

  function AntigravityIcon({
    size = 16,
    "aria-hidden": ariaHidden = true,
    ...rest
  }: {
    size?: number | string;
    "aria-hidden"?: boolean;
    [key: string]: unknown;
  }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 207 207"
        fill="currentColor"
        aria-hidden={ariaHidden}
        {...rest}
      >
        <path d="M175.277 181.636C185.19 189.071 200.06 184.115 186.429 170.484C145.536 130.83 154.211 21.7824 103.404 21.7824C52.5979 21.7824 61.2722 130.83 20.3793 170.484C5.50915 185.354 21.6185 189.071 31.5319 181.636C69.9464 155.614 67.4681 109.764 103.404 109.764C139.34 109.764 136.862 155.614 175.277 181.636Z" />
      </svg>
    );
  }

  const supportsTurnFolderFallback =
    typeof ctx.agents.harness?.resolveConversationFolder === "function" &&
    typeof ctx.host?.probeDirectory === "function";

  ctx.agents.register<AntigravityConfig>({
    id: "antigravity",
    title: "Antigravity",
    description:
      "Local Google Antigravity (agy acp) coding agent tied to a per-agent workspace directory and custom AGENTS.md.",
    icon: AntigravityIcon,
    supportsGuardedWake: true,
    conversationAddsAttention: true,
    resumes: true,
    credentialsRenewed: providerRuntime.credentialsRenewed,
    invocationRouting: true,
    conversationFolders: true,
    ...(supportsTurnFolderFallback ? { turnFolderFallback: true as const } : {}),
    conversationSections: true,
    notes: true,
    timeoutMs: HANDOVER_TIMEOUT_MS,
    skillFolders: SKILL_FOLDERS,
    protectionUnavailable: PROTECTION_UNAVAILABLE,
    migrationWarning: MIGRATION_WARNING,
    defaults: () => ({ config: { ...DEFAULT_CONFIG } }),
    summary: (agent) => formatAgentSummary(normalizeConfig(agent.config)),
    carry: carryConfig,
    adopt: adoptCarry,
    readModelSettings: (saved, context) =>
      readAntigravityModelSettings(saved, providerRuntime.getDefaults(), context),
    settingsProposal: SETTINGS_PROPOSAL_SUPPORT,
    describeMigration,
    syncedSettings: {
      schema: SYNCED_SETTINGS_SCHEMA,
      withSynced: applySyncedSettings,
    },
    provider: {
      ...providerRuntime.provider,
      DialogBody: uiViews.ProviderDialogBody,
      DefaultControl: uiViews.ProviderDefaultControl,
    },
    Create: uiViews.Create,
    CreateConfiguration: uiViews.CreateConfiguration,
    CreateModel: uiViews.CreateModel,
    createModelReportsReadiness: true,
    CreateThinking: uiViews.CreateThinking,
    models: (agent) => providerRuntime.models(agent),
    usage: (agent, options) =>
      usageStore.readUsage(
        agent.key,
        options?.since ?? 0,
        options?.signal ?? new AbortController().signal,
      ),
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        reconcilesConfig: true,
        component: uiViews.SettingsTab,
      },
      createActivityTab(ctx, transcriptStore, {
        sessions: runner.sessions,
        getConversationLabel: runner.getConversationLabel,
      }),
    ],
    async readFile(agent, filePath, signal) {
      signal.throwIfAborted();
      if (agent.protection) {
        throw new Error(PROTECTION_UNAVAILABLE);
      }
      if (typeof ctx.host?.readFile !== "function") {
        throw new Error(
          "Workspace file access requires Buzz Desktop with local file host support.",
        );
      }
      const safePath = validateWorkspaceRelativePath(filePath);
      const config = normalizeConfig(agent.config);
      const cwd = await resolveWorkspaceDir(ctx.host, config.workspace, { create: false });
      signal.throwIfAborted();
      return await ctx.host.readFile(safePath, { cwd });
    },
    sessions: runner.sessions,
    sessionControls: runner.sessionControls,
    run: (delivery) => runner.run(delivery),
    runOnce: (turn) => runner.runOnce(turn),
    retire: (agentKey) => runner.retire(agentKey),
  });
}
