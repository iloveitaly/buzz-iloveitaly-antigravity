import type {
  AgentMigrationSetting,
  AgentModelResolution,
  AgentModelSetting,
  AgentModelSettings,
  AgentModelSettingsContext,
  AgentSettingsProposalSupport,
  Carry,
  HarnessScope,
} from "@buzz/author";

export type AntigravityConfig = Readonly<{
  model: string;
  effort: string;
  instructions: string;
  workspace: string;
  scope: HarnessScope;
  sandbox: boolean;
  minimalPrompt: boolean;
  includeDefaultCustomizations: boolean;
}>;

export const DEFAULT_CONFIG: AntigravityConfig = {
  model: "",
  effort: "",
  instructions: "",
  workspace: "~/.buzz",
  scope: "thread",
  sandbox: false,
  minimalPrompt: false,
  includeDefaultCustomizations: true,
};

export const SKILL_FOLDERS: readonly string[] = [
  "~/.gemini/config/skills",
  "~/.agents/skills",
];

export const PROTECTION_UNAVAILABLE =
  "Antigravity runs as an external harness and cannot enforce Buzz's native protected-agent containment. Use Antigravity's built-in OS sandbox setting for unprotected agents instead.";

export const MIGRATION_WARNING =
  "Switching to Antigravity starts fresh Antigravity sessions; prior harness conversation history is not transferred, and model/thinking selections reset to Antigravity defaults.";

/**
 * Buzz's maximum allowed `timeoutMs` (`TIMEOUT_LIMIT_MS` = 30m); bounds only
 * pre-handover steps (such as waiting for compaction) before `workingUntil(done)`.
 * Once handed over, active and queued turns ignore `TimeoutError` and have no execution timeout.
 */
export const HANDOVER_TIMEOUT_MS = 30 * 60_000;

export const SYNCED_SETTINGS_SCHEMA = {
  model: "string",
  effort: "string",
  scope: ["thread", "channel"],
} as const;

export const SETTINGS_PROPOSAL_SUPPORT: AgentSettingsProposalSupport = Object.freeze({});

export function readAntigravityModelSettings(
  rawConfig: Partial<AntigravityConfig> | undefined,
  providerDefaults?: Readonly<{ model: string; effort: string }>,
  context?: Partial<AgentModelSettingsContext>,
): AgentModelSettings {
  const saved = normalizeConfig(rawConfig);
  const execution = context?.execution ?? "local";
  const unavailable =
    execution === "unavailable"
      ? ("execution-unavailable" as const)
      : execution === "remote"
        ? ("remote" as const)
        : undefined;

  const configuredModel = saved.model.trim();
  const routeSelected = isRouteModel(configuredModel);
  const configuredEffort = routeSelected ? "" : saved.effort.trim();
  const deviceModel = launchModelForConfig(providerDefaults?.model ?? "");
  const deviceEffort =
    !routeSelected && (!configuredModel || configuredModel === deviceModel)
      ? (providerDefaults?.effort.trim() ?? "")
      : "";

  const resolvedModel: AgentModelResolution = unavailable
    ? { unavailable }
    : configuredModel
      ? { value: configuredModel, source: "configured" }
      : deviceModel
        ? { value: deviceModel, source: "device" }
        : { unavailable: "unknown" };

  const resolvedEffort: AgentModelResolution = unavailable
    ? { unavailable }
    : configuredEffort
      ? { value: configuredEffort, source: "configured" }
      : deviceEffort
        ? { value: deviceEffort, source: "device" }
        : { unavailable: "unknown" };

  const model: AgentModelSetting = configuredModel
    ? { source: "configured", value: configuredModel, resolved: resolvedModel }
    : { source: "default", resolved: resolvedModel };

  const effort: AgentModelSetting = configuredEffort
    ? { source: "configured", value: configuredEffort, resolved: resolvedEffort }
    : { source: "default", resolved: resolvedEffort };

  return { model, effort };
}

export const ROUTE_MODEL_PREFIX = "route:";

export function routeOfModel(model: string | undefined): string | undefined {
  const value = model?.trim();
  return value?.startsWith(ROUTE_MODEL_PREFIX)
    ? value.slice(ROUTE_MODEL_PREFIX.length) || undefined
    : undefined;
}

export function isRouteModel(model: string | undefined): boolean {
  return routeOfModel(model) !== undefined;
}

export function launchModelForConfig(model: string): string {
  const trimmed = model.trim();
  return isRouteModel(trimmed) ? "" : trimmed;
}

export function resolveTurnModelAndEffort(params: Readonly<{
  deliveryModel: string;
  deliveryEffort: string;
  routedModel?: string;
  routedEffort?: string;
  inheritedStickyModel: string;
  inheritedStickyEffort: string;
  configModel: string;
  configEffort: string;
  providerDefaults?: Readonly<{ model: string; effort: string }>;
}>): Readonly<{
  stickyModel: string;
  stickyEffort: string;
  desiredModel: string;
  desiredEffort: string;
}> {
  const deliveryModel = params.deliveryModel.trim();
  const deliveryEffort = params.deliveryEffort.trim();
  const routedModel = !deliveryModel ? launchModelForConfig(params.routedModel ?? "") : "";
  const routedEffort =
    !deliveryEffort && (!deliveryModel || routedModel === deliveryModel)
      ? params.routedEffort?.trim() || ""
      : "";
  const inheritedStickyModel = launchModelForConfig(params.inheritedStickyModel);
  const inheritedStickyEffort = inheritedStickyModel ? params.inheritedStickyEffort.trim() : "";
  const configModel = launchModelForConfig(params.configModel);
  const configEffort = configModel ? params.configEffort.trim() : "";
  const providerDefaultModel = launchModelForConfig(params.providerDefaults?.model ?? "");

  const stickyModel = deliveryModel || inheritedStickyModel;
  // Do not carry an older model's sticky effort across an explicit switch to a different model.
  const canKeepStickyEffort = !deliveryModel || deliveryModel === inheritedStickyModel;
  const stickyEffort = deliveryEffort || (canKeepStickyEffort ? inheritedStickyEffort : "");

  const turnPickModel = deliveryModel || routedModel;
  const explicitModel = turnPickModel || stickyModel || configModel;
  const desiredModel = explicitModel || providerDefaultModel;

  const canUseTurnPickEffort =
    !turnPickModel || !routedModel || turnPickModel === routedModel;
  const canUseStickyEffort =
    !turnPickModel || !stickyModel || turnPickModel === stickyModel;
  const canUseConfigEffort =
    (!turnPickModel && !stickyModel) ||
    !configModel ||
    (turnPickModel || stickyModel) === configModel;
  const canUseProviderEffort =
    !explicitModel || explicitModel === providerDefaultModel;

  const desiredEffort =
    deliveryEffort ||
    (canUseTurnPickEffort ? routedEffort : "") ||
    (canUseStickyEffort ? stickyEffort : "") ||
    (canUseConfigEffort ? configEffort : "") ||
    (canUseProviderEffort ? params.providerDefaults?.effort.trim() || "" : "");

  return { stickyModel, stickyEffort, desiredModel, desiredEffort };
}

export function isValidWorkspace(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  return /^(?:\/|~(?:\/|$))/.test(trimmed);
}

export function normalizeConfig(
  config: Partial<AntigravityConfig> | undefined,
): AntigravityConfig {
  return {
    model: typeof config?.model === "string" ? config.model : DEFAULT_CONFIG.model,
    effort: typeof config?.effort === "string" ? config.effort : DEFAULT_CONFIG.effort,
    instructions:
      typeof config?.instructions === "string"
        ? config.instructions
        : DEFAULT_CONFIG.instructions,
    workspace: isValidWorkspace(config?.workspace)
      ? config.workspace.trim()
      : DEFAULT_CONFIG.workspace,
    scope: config?.scope === "channel" ? "channel" : "thread",
    sandbox: typeof config?.sandbox === "boolean" ? config.sandbox : DEFAULT_CONFIG.sandbox,
    minimalPrompt:
      typeof config?.minimalPrompt === "boolean"
        ? config.minimalPrompt
        : DEFAULT_CONFIG.minimalPrompt,
    includeDefaultCustomizations:
      typeof config?.includeDefaultCustomizations === "boolean"
        ? config.includeDefaultCustomizations
        : DEFAULT_CONFIG.includeDefaultCustomizations,
  };
}

export function carryConfig(config: AntigravityConfig): Carry {
  const normalized = normalizeConfig(config);
  const out: {
    instructions?: string;
    workspace?: string;
    sessionScope: HarnessScope;
  } = {
    sessionScope: normalized.scope,
  };
  if (normalized.instructions.trim().length > 0) {
    out.instructions = normalized.instructions;
  }
  if (isValidWorkspace(config?.workspace)) {
    out.workspace = config.workspace.trim();
  }
  return out;
}

export function adoptCarry(
  carry: Carry,
  config: AntigravityConfig,
): AntigravityConfig {
  const base = normalizeConfig(config);
  const instructions =
    typeof carry.instructions === "string" && carry.instructions.trim().length > 0
      ? carry.instructions
      : base.instructions;
  const workspace = isValidWorkspace(carry.workspace)
    ? carry.workspace.trim()
    : base.workspace;
  const scope: HarnessScope =
    carry.sessionScope === "channel"
      ? "channel"
      : carry.sessionScope === "thread"
        ? "thread"
        : base.scope;

  return {
    ...base,
    instructions,
    workspace,
    scope,
  };
}

export function applySyncedSettings(
  config: AntigravityConfig,
  settings: Readonly<Record<string, string>>,
): AntigravityConfig {
  const base = normalizeConfig(config);
  const scope: HarnessScope =
    settings.scope === "channel"
      ? "channel"
      : settings.scope === "thread"
        ? "thread"
        : DEFAULT_CONFIG.scope;

  return {
    ...base,
    model: typeof settings.model === "string" ? settings.model : DEFAULT_CONFIG.model,
    effort: typeof settings.effort === "string" ? settings.effort : DEFAULT_CONFIG.effort,
    scope,
  };
}

export function describeMigration(
  config: AntigravityConfig,
): readonly AgentMigrationSetting[] {
  const normalized = normalizeConfig(config);
  return [
    {
      id: "workspace",
      label: `Workspace: ${normalized.workspace}`,
      isOverride: normalized.workspace !== DEFAULT_CONFIG.workspace,
    },
    {
      id: "scope",
      label: `Session scope: ${normalized.scope}`,
      isOverride: normalized.scope !== DEFAULT_CONFIG.scope,
    },
    {
      id: "sandbox",
      label: normalized.sandbox
        ? "Execution: Sandboxed (--sandbox)"
        : "Execution: Full access (unsandboxed)",
      isOverride: normalized.sandbox !== DEFAULT_CONFIG.sandbox,
    },
    {
      id: "minimalPrompt",
      label: normalized.minimalPrompt
        ? "Prompt: Minimal Buzz prompt"
        : "Prompt: Standard Buzz prompt",
      isOverride: normalized.minimalPrompt !== DEFAULT_CONFIG.minimalPrompt,
    },
    {
      id: "includeDefaultCustomizations",
      label: normalized.includeDefaultCustomizations
        ? "Customizations: Include global/default"
        : "Customizations: Workspace-only",
      isOverride:
        normalized.includeDefaultCustomizations !==
        DEFAULT_CONFIG.includeDefaultCustomizations,
    },
  ];
}

export function formatAgentSummary(config: AntigravityConfig): string {
  const normalized = normalizeConfig(config);
  const parts: string[] = [normalized.workspace];
  if (normalized.minimalPrompt) {
    parts.push("minimal prompt");
  }
  if (!normalized.includeDefaultCustomizations) {
    parts.push("workspace-only customizations");
  }
  if (normalized.sandbox) {
    parts.push("sandbox");
  }
  return parts.join(" · ");
}
