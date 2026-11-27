import type {
  AgentMigrationSetting,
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

export const HANDOVER_TIMEOUT_MS = 2 * 60_000;

export const SYNCED_SETTINGS_SCHEMA = {
  model: "string",
  effort: "string",
  scope: ["thread", "channel"],
} as const;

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
