import type {
  Agent,
  AgentKey,
  AgentProvider,
  AgentProviderSnapshot,
  Context,
  Effort,
  Model,
  Models,
} from "@buzz/author";
import {
  AcpClient,
  AcpRpcError,
  detectMise,
  flattenConfigOptionValues,
  type AcpConfigOption,
  type AcpSessionResult,
} from "./acp-bridge.ts";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  type AntigravityConfig,
} from "./config.ts";
import {
  DISPOSED_RUNTIME_ERROR,
  isDesktopHost,
  isDesktopUnavailableError,
  resolveWorkspaceDir,
} from "./utils.ts";

/** In-memory TTL for discovered models/thinking levels so UI dropdowns stay instant without spawning repeated `agy acp` probes (cleared immediately by Recheck). */
export const MODELS_CACHE_TTL_MS = 5 * 60_000;
/** Backoff after a failed ACP model probe before retrying ACP (falls back to `agy models` TSV during cooldown). */
export const MODELS_FAILURE_COOLDOWN_MS = 15_000;
export const PROVIDER_DEFAULTS_STORAGE_KEY = "com.iloveitaly.antigravity.provider-defaults.v1";

export type AntigravityProviderDefaults = Readonly<{
  model: string;
  effort: string;
}>;

export const DEFAULT_PROVIDER_DEFAULTS: AntigravityProviderDefaults = Object.freeze({
  model: "gemini-helium",
  effort: "high",
});

function readStoredProviderDefaults(raw: string | null | undefined): AntigravityProviderDefaults {
  if (!raw) return DEFAULT_PROVIDER_DEFAULTS;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_PROVIDER_DEFAULTS;
    const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
    const effort = typeof parsed.effort === "string" ? parsed.effort.trim() : "";
    if (!model && !effort) return DEFAULT_PROVIDER_DEFAULTS;
    return Object.freeze({ model, effort });
  } catch {
    return DEFAULT_PROVIDER_DEFAULTS;
  }
}

const INSTALL_GUIDANCE =
  "Could not run `agy --version`. Install the Google Antigravity CLI (`agy`) so it is available on PATH, then sign in with `agy` or `agy acp --login` (or set `GEMINI_API_KEY` in your environment).";

const AUTH_GUIDANCE =
  "Antigravity CLI is installed but not signed in. Run `agy` or `agy acp --login` in your terminal to sign in, or start Buzz with `GEMINI_API_KEY` set in your environment. Buzz never stores raw API keys.";

const DESKTOP_ONLY_GUIDANCE =
  "Antigravity runs locally via the `agy` CLI and requires Buzz Desktop with local process and MCP host support.";

const EFFORT_ORDER: readonly string[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const DEFAULT_EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

const EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;

function stripEffortSuffixFromLabel(label: string): string {
  return label
    .replace(/\s*\((?:minimal|low|medium|high|xhigh|extra|max)\)\s*$/i, "")
    .trim();
}

function groupModelVariants(
  rows: readonly Readonly<{ id: string; label: string }>[],
): DiscoveredModelCatalog {
  const effortSetsByBase = new Map<string, Set<string>>();
  for (const row of rows) {
    const match = EFFORT_SUFFIX_RE.exec(row.id);
    if (!match) continue;
    const baseId = match[1];
    const effortId = match[2].toLowerCase();
    let set = effortSetsByBase.get(baseId);
    if (!set) {
      set = new Set();
      effortSetsByBase.set(baseId, set);
    }
    set.add(effortId);
  }

  type GroupAccumulator = {
    id: string;
    label: string;
    effortIds: string[];
    seenEfforts: Set<string>;
  };

  const orderedIds: string[] = [];
  const groups = new Map<string, GroupAccumulator>();

  for (const row of rows) {
    const match = EFFORT_SUFFIX_RE.exec(row.id);
    if (match && (effortSetsByBase.get(match[1])?.size ?? 0) >= 2) {
      const baseId = match[1];
      const effortId = match[2].toLowerCase();
      let acc = groups.get(baseId);
      if (!acc) {
        acc = {
          id: baseId,
          label: stripEffortSuffixFromLabel(row.label) || baseId,
          effortIds: [],
          seenEfforts: new Set(),
        };
        groups.set(baseId, acc);
        orderedIds.push(baseId);
      }
      if (!acc.seenEfforts.has(effortId)) {
        acc.seenEfforts.add(effortId);
        acc.effortIds.push(effortId);
      }
    } else if (!groups.has(row.id)) {
      groups.set(row.id, {
        id: row.id,
        label: row.label || row.id,
        effortIds: [],
        seenEfforts: new Set(),
      });
      orderedIds.push(row.id);
    }
  }

  const models: Model[] = orderedIds.map((id) => {
    const acc = groups.get(id)!;
    if (acc.effortIds.length === 0) {
      return { id: acc.id, label: acc.label, efforts: [] };
    }
    const defaultEffort = acc.effortIds[0];
    const sortedEfforts: Effort[] = acc.effortIds
      .slice()
      .sort((a, b) => effortSortRank(a) - effortSortRank(b))
      .map((effortId) => ({
        id: effortId,
        label: formatEffortLabel(effortId),
      }));
    return {
      id: acc.id,
      label: acc.label,
      efforts: sortedEfforts,
      effort: defaultEffort,
    };
  });

  return {
    defaultCurrent: models[0]?.id ?? "",
    models,
  };
}

function parseAgyModelsTsv(stdout: string): DiscoveredModelCatalog {
  const rows: Array<{ id: string; label: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const tabIdx = rawLine.indexOf("\t");
    if (tabIdx === -1) continue;
    const id = rawLine.slice(0, tabIdx).trim();
    if (!id) continue;
    const label = rawLine.slice(tabIdx + 1).trim();
    rows.push({ id, label: label || id });
  }
  return groupModelVariants(rows);
}

type DiscoveredModelCatalog = Readonly<{
  defaultCurrent: string;
  models: readonly Model[];
}>;

type CachedCatalog = Readonly<{
  catalog: DiscoveredModelCatalog;
  fetchedAt: number;
  source: "acp" | "tsv";
}>;

export type AntigravityProviderState = Omit<AgentProvider, "DialogBody" | "DefaultControl">;

export type AntigravityProviderRuntime = Readonly<{
  provider: AntigravityProviderState;
  ensureChecked(): void;
  models(agent: Agent<AntigravityConfig>): Promise<Models>;
  getVersionText(): string | null;
  getDefaults(): AntigravityProviderDefaults;
  saveDefaults(next: AntigravityProviderDefaults): Promise<void>;
  subscribeDefaults(listener: () => void): () => void;
  credentialsRenewed(
    listener: (covers?: (agent: AgentKey) => boolean) => void,
  ): () => void;
  dispose(): Promise<void>;
}>;

function isAuthenticationError(error: unknown): boolean {
  if (error instanceof AcpRpcError && error.code === -32000) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /authentication required|not authenticated|unauthenticated|sign in|login required/i.test(
    message,
  );
}

function formatEffortLabel(
  effortId: string,
  labelOverrides?: ReadonlyMap<string, string>,
): string {
  const override = labelOverrides?.get(effortId) ?? labelOverrides?.get(effortId.toLowerCase());
  if (override) return override;
  const known = DEFAULT_EFFORT_LABELS[effortId.toLowerCase()];
  if (known) return known;
  return effortId.length > 0
    ? effortId[0].toUpperCase() + effortId.slice(1)
    : effortId;
}

function effortSortRank(effortId: string, orderOverrides?: ReadonlyMap<string, number>): number {
  const lower = effortId.toLowerCase();
  const baseRank = EFFORT_ORDER.indexOf(lower);
  if (baseRank >= 0) return baseRank;
  const customRank = orderOverrides?.get(effortId) ?? orderOverrides?.get(lower);
  if (customRank !== undefined) return EFFORT_ORDER.length + customRank;
  return EFFORT_ORDER.length + 1_000;
}

function findConfigOption(
  options: readonly AcpConfigOption[] | undefined,
  idOrCategory: string,
): AcpConfigOption | undefined {
  return options?.find((opt) => opt.id === idOrCategory || opt.category === idOrCategory);
}

function parseSessionModels(session: AcpSessionResult): DiscoveredModelCatalog {
  const modelOption = findConfigOption(session.configOptions, "model");
  const thoughtOption = findConfigOption(session.configOptions, "thought_level");

  const effortLabelOverrides = new Map<string, string>();
  const effortOrderOverrides = new Map<string, number>();
  const knownEffortIds = new Set<string>(EFFORT_ORDER);

  const thoughtValues = flattenConfigOptionValues(thoughtOption?.options);
  for (let i = 0; i < thoughtValues.length; i++) {
    const opt = thoughtValues[i];
    const lower = opt.value.toLowerCase();
    knownEffortIds.add(lower);
    effortOrderOverrides.set(lower, i);
    if (opt.name?.trim()) {
      effortLabelOverrides.set(lower, opt.name.trim());
    }
  }

  const currentModelId = modelOption?.currentValue?.trim() ?? "";
  const currentEffortId = thoughtOption?.currentValue?.trim() ?? "";
  const availableModels = session.models?.availableModels ?? [];
  const modelValues = flattenConfigOptionValues(modelOption?.options);

  if (modelValues.length > 0) {
    const baseModelIds = new Set(modelValues.map((o) => o.value));
    const currentThoughtEfforts: Effort[] = thoughtValues.map((opt) => ({
      id: opt.value,
      label: opt.name?.trim() || formatEffortLabel(opt.value, effortLabelOverrides),
    }));

    const models: Model[] = modelValues.map((opt) => {
      const id = opt.value;
      const label = opt.name?.trim() || id;

      if (id === currentModelId && currentThoughtEfforts.length > 0) {
        const defaultEffort = currentThoughtEfforts.some((e) => e.id === currentEffortId)
          ? currentEffortId
          : currentThoughtEfforts[0].id;
        return {
          id,
          label,
          efforts: currentThoughtEfforts,
          ...(defaultEffort ? { effort: defaultEffort } : {}),
        };
      }

      if (availableModels.length > 0) {
        const prefix = `${id}-`;
        const seenEfforts = new Set<string>();
        const matchedEffortIds: string[] = [];

        for (const variant of availableModels) {
          if (!variant.modelId.startsWith(prefix)) continue;
          if (baseModelIds.has(variant.modelId)) continue;
          const suffix = variant.modelId.slice(prefix.length);
          const lower = suffix.toLowerCase();
          if (!knownEffortIds.has(lower) || seenEfforts.has(lower)) continue;
          seenEfforts.add(lower);
          matchedEffortIds.push(suffix);
        }

        if (matchedEffortIds.length > 0) {
          const defaultEffort = matchedEffortIds[0];
          const sortedEfforts: Effort[] = matchedEffortIds
            .slice()
            .sort(
              (a, b) =>
                effortSortRank(a, effortOrderOverrides) -
                effortSortRank(b, effortOrderOverrides),
            )
            .map((effortId) => ({
              id: effortId,
              label: formatEffortLabel(effortId, effortLabelOverrides),
            }));
          return {
            id,
            label,
            efforts: sortedEfforts,
            effort: defaultEffort,
          };
        }

        return { id, label, efforts: [] };
      }

      if (currentThoughtEfforts.length > 0) {
        const defaultEffort = currentThoughtEfforts.some((e) => e.id === currentEffortId)
          ? currentEffortId
          : currentThoughtEfforts[0].id;
        return {
          id,
          label,
          efforts: currentThoughtEfforts,
          ...(defaultEffort ? { effort: defaultEffort } : {}),
        };
      }

      return { id, label, efforts: [] };
    });

    return {
      defaultCurrent: currentModelId || models[0]?.id || "",
      models,
    };
  }

  if (availableModels.length > 0) {
    const grouped = groupModelVariants(
      availableModels.map((m) => ({ id: m.modelId, label: m.name?.trim() || m.modelId })),
    );
    const currentFromAvailable = session.models?.currentModelId?.trim() ?? "";
    const matchedCurrent = EFFORT_SUFFIX_RE.exec(currentFromAvailable);
    const resolvedCurrent =
      currentModelId ||
      (matchedCurrent && grouped.models.some((m) => m.id === matchedCurrent[1])
        ? matchedCurrent[1]
        : currentFromAvailable) ||
      grouped.defaultCurrent;
    return {
      defaultCurrent: resolvedCurrent,
      models: grouped.models,
    };
  }

  return {
    defaultCurrent: currentModelId,
    models: [],
  };
}

function buildAgentModelsResponse(
  catalog: DiscoveredModelCatalog,
  agent: Agent<AntigravityConfig>,
  providerDefaults: AntigravityProviderDefaults,
): Models {
  const config = normalizeConfig(agent?.config);
  const configuredModel = config.model.trim();
  const providerDefaultModel =
    providerDefaults.model && catalog.models.some((m) => m.id === providerDefaults.model)
      ? providerDefaults.model
      : "";
  const current =
    configuredModel ||
    providerDefaultModel ||
    catalog.defaultCurrent ||
    catalog.models[0]?.id ||
    "";
  return {
    current,
    models: catalog.models.map((m) => ({
      id: m.id,
      label: m.label,
      efforts: m.efforts.map((e) => ({ id: e.id, label: e.label })),
      ...(m.effort !== undefined ? { effort: m.effort } : {}),
    })),
  };
}

export function createAntigravityProvider(ctx: Context): AntigravityProviderRuntime {
  const listeners = new Set<() => void>();
  const defaultListeners = new Set<() => void>();
  const renewalListeners = new Set<(covers?: (agent: AgentKey) => boolean) => void>();
  const activeProbeClients = new Set<AcpClient>();
  const FOCUS_RENEWAL_COOLDOWN_MS = 1_500;
  let detachFocusRenewalCheck: (() => void) | undefined;
  let lastFocusCheckAt = 0;
  let disposed = false;
  let hasChecked = false;
  let versionText: string | null = null;
  let useMiseFallback = false;
  let checkSeq = 0;
  let cachedCatalog: CachedCatalog | null = null;
  let lastDiscoveryFailureAt = 0;
  let inFlightProbe: Promise<DiscoveredModelCatalog> | null = null;
  let currentDefaults: AntigravityProviderDefaults = readStoredProviderDefaults(
    ctx.agents?.storage?.get?.(PROVIDER_DEFAULTS_STORAGE_KEY),
  );

  function notifyDefaults(): void {
    for (const listener of Array.from(defaultListeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining subscribers even if one throws.
      }
    }
  }

  async function saveDefaults(next: AntigravityProviderDefaults): Promise<void> {
    const trimmedModel = next.model.trim();
    const trimmedEffort = next.effort.trim();
    const isBuiltInDefault =
      (!trimmedModel && !trimmedEffort) ||
      (trimmedModel === DEFAULT_PROVIDER_DEFAULTS.model &&
        trimmedEffort === DEFAULT_PROVIDER_DEFAULTS.effort);
    const normalized: AntigravityProviderDefaults = isBuiltInDefault
      ? DEFAULT_PROVIDER_DEFAULTS
      : Object.freeze({
          model: trimmedModel,
          effort: trimmedEffort,
        });
    const payload = isBuiltInDefault
      ? null
      : JSON.stringify({ version: 1, model: normalized.model, effort: normalized.effort });
    if (ctx.agents?.storage?.set) {
      await ctx.agents.storage.set(PROVIDER_DEFAULTS_STORAGE_KEY, payload);
    }
    currentDefaults = normalized;
    notifyDefaults();
  }

  let currentSnapshot: AgentProviderSnapshot = isDesktopHost(ctx, {
    requireRunCommand: true,
  })
    ? Object.freeze({ readiness: "checking" })
    : Object.freeze({
        readiness: "attention",
        attentionLabel: "Buzz Desktop required",
        attentionDescription: DESKTOP_ONLY_GUIDANCE,
      });

  function notify(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining subscribers even if one throws.
      }
    }
  }

  function setSnapshot(next: AgentProviderSnapshot): void {
    currentSnapshot = Object.freeze(next);
    notify();
  }

  function notifyCredentialsRenewed(): void {
    if (disposed || renewalListeners.size === 0) return;
    for (const listener of Array.from(renewalListeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners even if one throws.
      }
    }
  }

  function syncFocusRenewalListener(): void {
    if (disposed || renewalListeners.size === 0) {
      if (detachFocusRenewalCheck) {
        detachFocusRenewalCheck();
        detachFocusRenewalCheck = undefined;
      }
      return;
    }
    if (detachFocusRenewalCheck) return;
    const win = (
      globalThis as {
        window?: {
          addEventListener?: (type: string, fn: () => void) => void;
          removeEventListener?: (type: string, fn: () => void) => void;
        };
      }
    ).window;
    if (
      typeof win?.addEventListener !== "function" ||
      typeof win?.removeEventListener !== "function"
    ) {
      return;
    }
    const onFocus = () => {
      if (disposed || renewalListeners.size === 0 || inFlightProbe) return;
      const now = Date.now();
      if (now - lastFocusCheckAt < FOCUS_RENEWAL_COOLDOWN_MS) return;
      lastFocusCheckAt = now;
      void check();
    };
    win.addEventListener("focus", onFocus);
    detachFocusRenewalCheck = () => {
      win.removeEventListener!("focus", onFocus);
    };
  }

  function cacheCatalog(catalog: DiscoveredModelCatalog, source: "acp" | "tsv"): void {
    if (catalog.models.length === 0) return;
    cachedCatalog = {
      catalog,
      fetchedAt: Date.now(),
      source,
    };
  }

  async function runAcpSessionProbe(
    workspace: string,
    sandbox: boolean,
  ): Promise<AcpSessionResult> {
    if (disposed) {
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }
    const cwd = await resolveWorkspaceDir(ctx.host, workspace, {
      create: true,
      fallbackOnError: true,
    });
    if (disposed) {
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }
    const client = await AcpClient.spawn(ctx.host, {
      sandbox,
      includeDefaultCustomizations: true,
      cwd,
      useMise: useMiseFallback,
      readOnly: true,
    });
    if (disposed) {
      await client.kill();
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }
    activeProbeClients.add(client);
    let sessionId: string | undefined;
    try {
      await client.initialize();
      const session = await client.sessionNew({ cwd, mcpServers: [] });
      sessionId = session.sessionId;
      return session;
    } finally {
      if (sessionId && client.isAlive()) {
        try {
          await client.sessionClose(sessionId);
        } catch {
          // Best-effort close on short-lived probe session.
        }
      }
      activeProbeClients.delete(client);
      await client.kill();
    }
  }

  async function discoverViaAcp(
    workspace: string,
    sandbox: boolean,
  ): Promise<DiscoveredModelCatalog> {
    const session = await runAcpSessionProbe(workspace, sandbox);
    const catalog = parseSessionModels(session);
    cacheCatalog(catalog, "acp");
    lastDiscoveryFailureAt = 0;
    return catalog;
  }

  async function check(): Promise<void> {
    hasChecked = true;
    const seq = ++checkSeq;
    // Readiness re-check always invalidates cached model discovery and failure backoff.
    cachedCatalog = null;
    lastDiscoveryFailureAt = 0;
    useMiseFallback = false;

    if (!isDesktopHost(ctx, { requireRunCommand: true })) {
      setSnapshot({
        readiness: "attention",
        attentionLabel: "Buzz Desktop required",
        attentionDescription: DESKTOP_ONLY_GUIDANCE,
      });
      return;
    }

    setSnapshot({ readiness: "checking" });

    let versionOutput: string | null = null;
    let desktopUnavailable = false;
    try {
      versionOutput = await ctx.host.runCommand("agy-version");
    } catch (err) {
      if (isDesktopUnavailableError(err)) {
        desktopUnavailable = true;
      }
      versionOutput = null;
    }

    if (disposed || seq !== checkSeq) return;

    if (desktopUnavailable) {
      versionText = null;
      setSnapshot({
        readiness: "attention",
        attentionLabel: "Buzz Desktop required",
        attentionDescription: DESKTOP_ONLY_GUIDANCE,
      });
      return;
    }

    let parsedVersion = versionOutput
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);

    if (!parsedVersion && !desktopUnavailable && (await detectMise(ctx.host))) {
      try {
        const miseVersionOutput = await ctx.host.runCommand("agy-version-mise");
        const miseParsedVersion = miseVersionOutput
          ?.split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        if (miseParsedVersion) {
          parsedVersion = miseParsedVersion;
          useMiseFallback = true;
        }
      } catch (err) {
        if (isDesktopUnavailableError(err)) {
          desktopUnavailable = true;
        }
      }
    }

    if (disposed || seq !== checkSeq) return;

    if (desktopUnavailable) {
      versionText = null;
      setSnapshot({
        readiness: "attention",
        attentionLabel: "Buzz Desktop required",
        attentionDescription: DESKTOP_ONLY_GUIDANCE,
      });
      return;
    }

    if (!parsedVersion) {
      versionText = null;
      setSnapshot({
        readiness: "attention",
        attentionLabel: "Install Antigravity CLI",
        attentionDescription: INSTALL_GUIDANCE,
      });
      return;
    }

    versionText = parsedVersion;

    // Always probe readiness in sandboxed mode regardless of agent default.
    const probePromise = discoverViaAcp(DEFAULT_CONFIG.workspace, true);
    inFlightProbe = probePromise;

    try {
      await probePromise;
      if (disposed || seq !== checkSeq) return;
      setSnapshot({ readiness: "ready" });
      notifyCredentialsRenewed();
    } catch (err) {
      if (disposed || seq !== checkSeq) return;
      if (isAuthenticationError(err)) {
        setSnapshot({
          readiness: "attention",
          attentionLabel: "Sign in to Antigravity",
          attentionDescription: AUTH_GUIDANCE,
        });
        return;
      }

      const detail = err instanceof Error ? err.message : String(err);
      setSnapshot({
        readiness: "attention",
        attentionLabel: "Antigravity unavailable",
        attentionDescription: `Antigravity ACP check failed: ${detail}. Verify \`agy\` is installed and signed in via \`agy\` or \`agy acp --login\` (or set \`GEMINI_API_KEY\`).`,
      });
    } finally {
      if (inFlightProbe === probePromise) {
        inFlightProbe = null;
      }
    }
  }

  async function models(agent: Agent<AntigravityConfig>): Promise<Models> {
    if (agent?.protection) {
      return buildAgentModelsResponse({ defaultCurrent: "", models: [] }, agent, currentDefaults);
    }

    if (
      cachedCatalog &&
      Date.now() - cachedCatalog.fetchedAt < MODELS_CACHE_TTL_MS
    ) {
      return buildAgentModelsResponse(cachedCatalog.catalog, agent, currentDefaults);
    }

    if (inFlightProbe) {
      try {
        const catalog = await inFlightProbe;
        if (catalog.models.length > 0) {
          return buildAgentModelsResponse(catalog, agent, currentDefaults);
        }
      } catch {
        // Fall through to fresh attempt / fallback below.
      }
    }

    // Always probe account-level models using default workspace + sandboxed mode
    // rather than an arbitrary agent's unsandboxed setting or custom workspace.
    const acpInCooldown =
      lastDiscoveryFailureAt > 0 &&
      Date.now() - lastDiscoveryFailureAt < MODELS_FAILURE_COOLDOWN_MS;
    if (!disposed && !acpInCooldown && typeof ctx.host?.spawn === "function") {
      const probePromise = discoverViaAcp(DEFAULT_CONFIG.workspace, true);
      inFlightProbe = probePromise;
      try {
        const catalog = await probePromise;
        if (!disposed) {
          if (currentSnapshot.readiness === "checking") {
            setSnapshot({ readiness: "ready" });
          }
          notifyCredentialsRenewed();
        }
        if (catalog.models.length > 0) {
          return buildAgentModelsResponse(catalog, agent, currentDefaults);
        }
      } catch {
        lastDiscoveryFailureAt = Date.now();
      } finally {
        if (inFlightProbe === probePromise) {
          inFlightProbe = null;
        }
      }
    }

    // Fallback to `agy models` TSV output when the ACP probe cannot complete
    if (!disposed && typeof ctx.host?.runCommand === "function") {
      const commands = useMiseFallback
        ? (["agy-models-mise", "agy-models"] as const)
        : (["agy-models"] as const);
      const tryTsvCommand = async (
        commandId: "agy-models" | "agy-models-mise",
      ): Promise<Models | undefined> => {
        try {
          const tsvOutput = await ctx.host.runCommand(commandId);
          if (tsvOutput) {
            const catalog = parseAgyModelsTsv(tsvOutput);
            if (catalog.models.length > 0) {
              cacheCatalog(catalog, "tsv");
              lastDiscoveryFailureAt = 0;
              return buildAgentModelsResponse(catalog, agent, currentDefaults);
            }
          }
        } catch {
          // Ignore command failures and allow fallback attempts.
        }
        return undefined;
      };

      for (const commandId of commands) {
        const result = await tryTsvCommand(commandId);
        if (result) return result;
      }

      if (!useMiseFallback && !disposed && (await detectMise(ctx.host))) {
        const result = await tryTsvCommand("agy-models-mise");
        if (result) return result;
      }
    }

    return buildAgentModelsResponse({ defaultCurrent: "", models: [] }, agent, currentDefaults);
  }

  const provider: AntigravityProviderState = {
    snapshot: () => currentSnapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check,
  };

  function ensureChecked(): void {
    if (disposed || hasChecked || currentSnapshot.readiness !== "checking") return;
    void check();
  }

  async function dispose(): Promise<void> {
    disposed = true;
    hasChecked = false;
    cachedCatalog = null;
    lastDiscoveryFailureAt = 0;
    inFlightProbe = null;
    listeners.clear();
    defaultListeners.clear();
    renewalListeners.clear();
    syncFocusRenewalListener();
    const clients = Array.from(activeProbeClients);
    activeProbeClients.clear();
    await Promise.all(clients.map((client) => client.kill()));
  }

  return {
    provider,
    ensureChecked,
    models,
    getVersionText: () => versionText,
    getDefaults: () => currentDefaults,
    saveDefaults,
    subscribeDefaults: (listener) => {
      defaultListeners.add(listener);
      return () => {
        defaultListeners.delete(listener);
      };
    },
    credentialsRenewed: (listener) => {
      if (disposed) return () => {};
      renewalListeners.add(listener);
      syncFocusRenewalListener();
      return () => {
        renewalListeners.delete(listener);
        syncFocusRenewalListener();
      };
    },
    dispose,
  };
}
