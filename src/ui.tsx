import type {
  Agent,
  AgentCreateProps,
  AgentProvider,
  AgentProviderSnapshot,
  AgentViewProps,
  ComponentType,
  Context,
  Effort,
  HarnessScope,
  Model,
  Models,
  PluginAccordionItem,
  PluginBadgeProps,
  PluginButtonProps,
  PluginFieldProps,
  PluginInputProps,
  PluginMenuItem,
  PluginPreferenceRowProps,
  PluginSelectOption,
  PluginSwitchPreferenceRowProps,
  PluginSwitchProps,
  PluginUi,
  ReactNode,
} from "@buzz/author";
import {
  DEFAULT_CONFIG,
  isRouteModel,
  isValidWorkspace,
  normalizeConfig,
  PROTECTION_UNAVAILABLE,
  type AntigravityConfig,
} from "./config.ts";
import {
  DEFAULT_PROVIDER_DEFAULTS,
  type AntigravityProviderDefaults,
} from "./provider.ts";
import type { RuntimeConfigChange } from "./runner.ts";
import {
  inspectWorkspaceAgentsMd,
  type WorkspaceAgentsMdStatus,
} from "./workspace-inspect.ts";

export type AntigravityUiDeps = Readonly<{
  ctx: Context;
  provider: Omit<AgentProvider, "DialogBody" | "DefaultControl">;
  ensureChecked?: () => void;
  getVersionText?: () => string | null;
  getDefaults?: () => AntigravityProviderDefaults;
  saveDefaults?: (next: AntigravityProviderDefaults) => Promise<void>;
  subscribeDefaults?: (listener: () => void) => () => void;
  models: (agent: Agent<AntigravityConfig>) => Promise<Models>;
  onRuntimeConfigChanged: (
    agentKey: string,
    next: RuntimeConfigChange,
  ) => Promise<void>;
}>;

export type AntigravityCreateConfigurationProps = AgentCreateProps<AntigravityConfig> & {
  harnessControl: ReactNode;
  rowsOnly?: boolean;
  onReadyChange?: (ready: boolean) => void;
};

export type AntigravityUiViews = Readonly<{
  Create: ComponentType<AgentCreateProps<AntigravityConfig>>;
  CreateConfiguration: ComponentType<AntigravityCreateConfigurationProps>;
  CreateModel: ComponentType<AgentCreateProps<AntigravityConfig>>;
  CreateThinking: ComponentType<AgentCreateProps<AntigravityConfig>>;
  SettingsTab: ComponentType<AgentViewProps<AntigravityConfig>>;
  ProviderDialogBody: ComponentType<{ onClose(): void }>;
  ProviderDefaultControl: ComponentType<{ onConfigure(): void }>;
  dispose(): void;
}>;

const EMPTY_MODELS: Models = { current: "", models: [] };

const WORKSPACE_ERROR_TEXT =
  "Workspace must be an absolute path (starting with /) or under your home directory (starting with ~/).";

const SANDBOX_DESCRIPTION =
  "Off by default (Full access). Enable to run agy acp with --sandbox and restrict terminal commands using Antigravity's OS sandbox.";

const FULL_ACCESS_NOTICE =
  "Full access (default): agy acp runs without --sandbox and has direct access to your workspace files, local tools, and network. Buzz Nostr keys stay inside Buzz.";

const MINIMAL_PROMPT_DESCRIPTION =
  "Skip Buzz's default system prompt so <pwd>/AGENTS.md owns the agent's persona and behavior; keeps only minimal Buzz MCP routing instructions.";

const SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION =
  "Pass --include-default-customizations=false to agy acp so global ~/.gemini/config rules and skills do not interfere with this workspace's AGENTS.md.";

const WORKSPACE_INSPECT_DEBOUNCE_MS = 250;

function readPluginUi(ctx: Context): Partial<PluginUi> | undefined {
  try {
    const candidate = ctx.reflect?.get?.("ui");
    if (candidate && typeof candidate === "object") {
      return candidate as Partial<PluginUi>;
    }
  } catch {
    // Host reflect.get("ui") unavailable or threw; fall back to plain HTML elements.
  }
  return undefined;
}

function readEditableConfig(
  config: Partial<AntigravityConfig> | undefined,
): AntigravityConfig {
  const normalized = normalizeConfig(config);
  return {
    ...normalized,
    workspace:
      typeof config?.workspace === "string" ? config.workspace : normalized.workspace,
  };
}

function toProbeAgent(
  agent: Agent<AntigravityConfig> | undefined,
  config: AntigravityConfig,
): Agent<AntigravityConfig> {
  if (agent) {
    return { ...agent, config };
  }
  return {
    key: "__antigravity_create__",
    pubkey: "",
    name: "Antigravity",
    type: "com.iloveitaly.antigravity/antigravity",
    owner: "",
    relay: "",
    place: "here",
    attention: {},
    skipped: {},
    timers: {},
    attentionEnabled: false,
    config,
  };
}

function findSelectedModel(catalog: Models, configuredModel: string): Model | undefined {
  const effectiveId =
    configuredModel.trim() || catalog.current.trim() || catalog.models[0]?.id || "";
  if (!effectiveId) return undefined;
  return catalog.models.find((m) => m.id === effectiveId);
}

function resolveEffortAfterModelChange(
  catalog: Models,
  nextModelId: string,
  currentEffort: string,
): string {
  if (isRouteModel(nextModelId)) return "";
  const trimmedEffort = currentEffort.trim();
  if (!trimmedEffort) return "";
  const nextModel = findSelectedModel(catalog, nextModelId);
  if (!nextModel) return trimmedEffort;
  return nextModel.efforts.some((e) => e.id === trimmedEffort) ? trimmedEffort : "";
}

function configsEqual(a: AntigravityConfig, b: AntigravityConfig): boolean {
  return (
    a.model === b.model &&
    a.effort === b.effort &&
    a.instructions === b.instructions &&
    a.workspace === b.workspace &&
    a.scope === b.scope &&
    a.sandbox === b.sandbox &&
    a.minimalPrompt === b.minimalPrompt &&
    a.includeDefaultCustomizations === b.includeDefaultCustomizations
  );
}

function defaultsEqual(
  a: AntigravityProviderDefaults,
  b: AntigravityProviderDefaults,
): boolean {
  return a.model.trim() === b.model.trim() && a.effort.trim() === b.effort.trim();
}

function modelFamilyOf(model: Model): string {
  const name = `${model.id} ${model.label}`.toLowerCase();
  if (/gemini/.test(name)) return "Gemini";
  if (/claude|anthropic|sonnet|opus|haiku|fable/.test(name)) return "Claude";
  if (/gpt|codex|openai/.test(name)) return "OpenAI";
  return "Other";
}

function groupModelsByFamily(models: readonly Model[]): Array<readonly [string, Model[]]> {
  const map = new Map<string, Model[]>();
  for (const model of models) {
    const family = modelFamilyOf(model);
    const list = map.get(family);
    if (list) list.push(model);
    else map.set(family, [model]);
  }
  return Array.from(map.entries()).sort(([a], [b]) => {
    if (a === "Gemini") return -1;
    if (b === "Gemini") return 1;
    if (a === "Other") return 1;
    if (b === "Other") return -1;
    return a.localeCompare(b);
  });
}

export function createAntigravityUi(deps: AntigravityUiDeps): AntigravityUiViews {
  const {
    ctx,
    provider,
    ensureChecked,
    getVersionText,
    getDefaults,
    saveDefaults,
    subscribeDefaults,
    models,
    onRuntimeConfigChanged,
  } = deps;
  const React = ctx.react;

  type StoredSettingsDraft = {
    base: AntigravityConfig;
    draft: AntigravityConfig;
    activeMounts: number;
    expireTimer?: ReturnType<typeof setTimeout>;
  };

  const SETTINGS_DRAFT_EXPIRE_MS = 100;

  function reconcileDraftWithSaved(
    stored: StoredSettingsDraft,
    nextSaved: AntigravityConfig,
  ): AntigravityConfig {
    return {
      model: stored.draft.model === stored.base.model ? nextSaved.model : stored.draft.model,
      effort: stored.draft.effort === stored.base.effort ? nextSaved.effort : stored.draft.effort,
      instructions:
        stored.draft.instructions === stored.base.instructions
          ? nextSaved.instructions
          : stored.draft.instructions,
      workspace:
        stored.draft.workspace === stored.base.workspace
          ? nextSaved.workspace
          : stored.draft.workspace,
      scope: stored.draft.scope === stored.base.scope ? nextSaved.scope : stored.draft.scope,
      sandbox:
        stored.draft.sandbox === stored.base.sandbox ? nextSaved.sandbox : stored.draft.sandbox,
      minimalPrompt:
        stored.draft.minimalPrompt === stored.base.minimalPrompt
          ? nextSaved.minimalPrompt
          : stored.draft.minimalPrompt,
      includeDefaultCustomizations:
        stored.draft.includeDefaultCustomizations === stored.base.includeDefaultCustomizations
          ? nextSaved.includeDefaultCustomizations
          : stored.draft.includeDefaultCustomizations,
    };
  }

  let sharedCatalog: Models = EMPTY_MODELS;
  const catalogListeners = new Set<() => void>();
  const settingsDrafts = new Map<string, StoredSettingsDraft>();

  function publishCatalog(next: Models): void {
    sharedCatalog = next;
    for (const listener of Array.from(catalogListeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners.
      }
    }
  }

  function useProviderSnapshot(
    options?: Readonly<{ skipAutoCheck?: boolean }>,
  ): AgentProviderSnapshot {
    const skipAutoCheck = Boolean(options?.skipAutoCheck);
    const [snap, setSnap] = React.useState<AgentProviderSnapshot>(() => provider.snapshot());
    React.useEffect(() => {
      setSnap(provider.snapshot());
      const unsub = provider.subscribe(() => {
        setSnap(provider.snapshot());
      });
      if (!skipAutoCheck && provider.snapshot().readiness === "checking") {
        ensureChecked?.();
      }
      return unsub;
    }, [skipAutoCheck]);
    return snap;
  }

  function useProviderDefaults(): AntigravityProviderDefaults {
    const [defaults, setDefaults] = React.useState<AntigravityProviderDefaults>(
      () => getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS,
    );
    React.useEffect(() => {
      setDefaults(getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS);
      if (!subscribeDefaults) return undefined;
      return subscribeDefaults(() => {
        setDefaults(getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS);
      });
    }, []);
    return defaults;
  }

  function useModelsCatalog(
    agent: Agent<AntigravityConfig> | undefined,
    config: AntigravityConfig,
    readiness: AgentProviderSnapshot["readiness"],
  ): Readonly<{ catalog: Models; loading: boolean }> {
    const [catalog, setCatalog] = React.useState<Models>(() => sharedCatalog);
    const [loading, setLoading] = React.useState<boolean>(false);

    React.useEffect(() => {
      const listener = () => setCatalog(sharedCatalog);
      catalogListeners.add(listener);
      return () => {
        catalogListeners.delete(listener);
      };
    }, []);

    React.useEffect(() => {
      if (agent?.protection || readiness === "attention") {
        setLoading(false);
        return;
      }
      let cancelled = false;
      setLoading(true);
      void models(toProbeAgent(agent, normalizeConfig(config)))
        .then((result) => {
          if (cancelled) return;
          publishCatalog(result);
          setCatalog(result);
          setLoading(false);
        })
        .catch(() => {
          if (cancelled) return;
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [agent?.key, agent?.protection, readiness]);

    return { catalog, loading };
  }

  function useWorkspaceAgentsMd(
    workspace: string,
  ): Readonly<{ status: WorkspaceAgentsMdStatus | null; checking: boolean }> {
    const [status, setStatus] = React.useState<WorkspaceAgentsMdStatus | null>(null);
    const [checking, setChecking] = React.useState<boolean>(false);
    const isInitialRef = React.useRef<boolean>(true);

    React.useEffect(() => {
      if (!isValidWorkspace(workspace)) {
        isInitialRef.current = false;
        setChecking(false);
        setStatus({ status: "invalid" });
        return undefined;
      }

      let cancelled = false;
      const runCheck = () => {
        setChecking(true);
        void inspectWorkspaceAgentsMd(ctx.host, workspace)
          .then((result) => {
            if (cancelled) return;
            setStatus(result);
            setChecking(false);
          })
          .catch(() => {
            if (cancelled) return;
            setStatus({ status: "unavailable" });
            setChecking(false);
          });
      };

      if (isInitialRef.current) {
        isInitialRef.current = false;
        runCheck();
        return () => {
          cancelled = true;
        };
      }

      setChecking(true);
      const timer = setTimeout(runCheck, WORKSPACE_INSPECT_DEBOUNCE_MS);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [workspace]);

    return { status, checking };
  }

  function AgentsMdStatus({
    status,
    checking,
    showPreview = false,
  }: Readonly<{
    status: WorkspaceAgentsMdStatus | null;
    checking: boolean;
    showPreview?: boolean;
  }>) {
    if (status?.status === "invalid") {
      return null;
    }

    let message: string | null = null;
    if (checking && !status) {
      message = "Checking workspace for AGENTS.md…";
    } else if (status?.status === "found") {
      message = `Found AGENTS.md (${status.bytes} B) — ${status.firstLine}`;
    } else if (status?.status === "missing") {
      message = `No AGENTS.md found in ${status.resolvedDir} (optional — add one to customize this agent's behavior).`;
    } else if (status?.status === "directory-missing") {
      message =
        "Directory does not exist yet (will be created on first turn, or create it with an AGENTS.md first).";
    } else if (checking) {
      message = "Checking workspace for AGENTS.md…";
    }

    if (!message) {
      return null;
    }

    const previewBlock =
      showPreview && status?.status === "found" && status.preview ? (
        <pre
          style={{
            margin: "6px 0 0",
            padding: "8px 10px",
            borderRadius: "var(--radius-control, 8px)",
            border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.12))",
            background: "var(--surface-inset, rgba(255, 255, 255, 0.04))",
            fontSize: "12px",
            lineHeight: 1.4,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: "180px",
            overflowY: "auto",
          }}
        >
          {status.preview}
        </pre>
      ) : null;

    return (
      <div
        role="status"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "4px",
          fontSize: "12px",
          color: "var(--text-subtle, inherit)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            flexWrap: "wrap",
          }}
        >
          {status?.status === "found" ? (
            <UiBadge tone="success">AGENTS.md</UiBadge>
          ) : null}
          <span>{message}</span>
        </div>
        {previewBlock ? (
          <UiAccordion
            variant="form"
            items={[
              {
                value: "agents-md-preview",
                title: "Preview AGENTS.md",
                content: previewBlock,
              },
            ]}
          />
        ) : null}
      </div>
    );
  }

  function CaretDownIcon({ size = 14 }: { size?: number }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={true}
        style={{ flexShrink: 0, color: "var(--text-subtle, currentColor)" }}
      >
        <path d="M4.5 6.5L8 10l3.5-3.5" />
      </svg>
    );
  }

  function CaretRightIcon({ size = 14 }: { size?: number }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={true}
        style={{ flexShrink: 0, color: "var(--text-subtle, currentColor)" }}
      >
        <path d="M6.5 4.5L10 8l-3.5 3.5" />
      </svg>
    );
  }

  function CheckMarkIcon({ visible }: { visible: boolean }) {
    return (
      <span
        aria-hidden={true}
        style={{
          display: "inline-flex",
          width: "14px",
          height: "14px",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          opacity: visible ? 1 : 0,
        }}
      >
        <svg
          width={13}
          height={13}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.5 8.5L6.5 11.5L12.5 5" />
        </svg>
      </span>
    );
  }

  function ChevronDown() {
    return (
      <span
        aria-hidden={true}
        style={{
          position: "absolute",
          right: "10px",
          top: "50%",
          transform: "translateY(-50%)",
          pointerEvents: "none",
          display: "inline-flex",
        }}
      >
        <CaretDownIcon size={14} />
      </span>
    );
  }

  function UiButton(props: PluginButtonProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Button === "function") {
      return <ui.Button {...props} />;
    }
    return (
      <button
        type={props.type ?? "button"}
        form={props.form}
        disabled={Boolean(props.disabled || props.loading)}
        onClick={props.onClick}
        title={props.title}
        aria-label={props["aria-label"]}
      >
        {props.children}
      </button>
    );
  }

  function UiInput(props: PluginInputProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Input === "function") {
      return <ui.Input {...props} />;
    }
    return (
      <input
        id={props.id}
        name={props.name}
        type={props.type ?? "text"}
        value={props.value ?? ""}
        placeholder={props.placeholder}
        disabled={props.disabled}
        readOnly={props.readOnly}
        maxLength={props.maxLength}
        aria-label={props["aria-label"]}
        onChange={(event: { target: { value: string } }) => {
          props.onValueChange?.(event.target.value);
        }}
      />
    );
  }

  function UiField(props: PluginFieldProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Field === "function") {
      return <ui.Field {...props} />;
    }
    return (
      <div className="buzz-field" style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <label className="buzz-field-label">
          {props.label}
          {props.optional ? " (optional)" : null}
        </label>
        {props.children}
        {props.description ? (
          <p className="buzz-field-description" style={{ margin: 0 }}>
            {props.description}
          </p>
        ) : null}
        {props.error ? (
          <p className="buzz-field-error" role="alert" style={{ margin: 0 }}>
            {props.error}
          </p>
        ) : null}
      </div>
    );
  }

  function UiSwitch(props: PluginSwitchProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Switch === "function") {
      return <ui.Switch {...props} />;
    }
    const labelText = "label" in props ? props.label : undefined;
    const ariaLabel = "aria-label" in props ? props["aria-label"] : labelText;
    return (
      <label
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "8px",
          cursor: props.disabled ? "default" : "pointer",
        }}
      >
        <input
          id={props.id}
          name={props.name}
          type="checkbox"
          role="switch"
          aria-checked={Boolean(props.checked)}
          aria-label={ariaLabel}
          checked={Boolean(props.checked)}
          disabled={props.disabled}
          onChange={(event: { target: { checked: boolean } }) => {
            props.onCheckedChange?.(event.target.checked);
          }}
        />
        {labelText ? <span>{labelText}</span> : null}
      </label>
    );
  }

  type UiSelectGroup = Readonly<{
    label: string;
    separator?: boolean;
    options: readonly PluginSelectOption[];
  }>;

  function UiSettingsGroup({
    layout = "form",
    children,
  }: Readonly<{
    layout?: "rows" | "form" | "cards";
    children?: ReactNode;
  }>) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.SettingsGroup === "function") {
      return <ui.SettingsGroup layout={layout}>{children}</ui.SettingsGroup>;
    }
    return (
      <div className="buzz-settings-group" data-layout={layout}>
        {children}
      </div>
    );
  }

  function UiBadge(props: PluginBadgeProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Badge === "function") {
      return <ui.Badge {...props} />;
    }
    return (
      <span
        className="buzz-badge"
        data-tone={props.tone ?? "neutral"}
        style={{
          display: "inline-flex",
          alignItems: "center",
          padding: "1px 6px",
          borderRadius: "var(--radius-capsule, 999px)",
          fontSize: "11px",
          fontWeight: 500,
          background: "var(--affordance-subtle, rgba(255, 255, 255, 0.08))",
          color: "var(--text-standard, inherit)",
        }}
      >
        {props.children}
      </span>
    );
  }

  function UiAccordion({
    items,
    variant = "form",
  }: Readonly<{
    items: readonly PluginAccordionItem[];
    variant?: "default" | "settings" | "form" | "section";
  }>) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.Accordion === "function") {
      return <ui.Accordion items={items} variant={variant} />;
    }
    return (
      <>
        {items.map((item) => (
          <details key={item.value}>
            <summary style={{ cursor: "pointer", userSelect: "none" }}>
              {item.title}
            </summary>
            {item.content}
          </details>
        ))}
      </>
    );
  }

  function UiPreferenceRow(props: PluginPreferenceRowProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.PreferenceRow === "function") {
      return <ui.PreferenceRow {...props} />;
    }
    return (
      <div
        className="buzz-preference-row"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--space-3, 12px)",
        }}
      >
        <div className="buzz-preference-row-content">
          <span className="buzz-preference-row-label">{props.title}</span>
          {props.subtitle ? (
            <span className="buzz-preference-row-description">{props.subtitle}</span>
          ) : null}
        </div>
        {props.trailing ? (
          <div className="buzz-preference-row-trailing">{props.trailing}</div>
        ) : null}
      </div>
    );
  }

  function UiSwitchPreferenceRow(props: PluginSwitchPreferenceRowProps) {
    const ui = readPluginUi(ctx);
    if (typeof ui?.SwitchPreferenceRow === "function") {
      return <ui.SwitchPreferenceRow {...props} />;
    }
    return (
      <div className="buzz-preference-row">
        <div className="buzz-preference-row-content">
          <span className="buzz-preference-row-label">{props.label}</span>
          {props.description ? (
            <span className="buzz-preference-row-description">
              {props.description}
            </span>
          ) : null}
        </div>
        <div className="buzz-preference-row-trailing">
          <UiSwitch
            id={props.id}
            name={props.name}
            aria-label={props["aria-label"] ?? props.label}
            checked={props.checked}
            disabled={props.disabled}
            onCheckedChange={props.onCheckedChange}
          />
        </div>
      </div>
    );
  }

  function UiSelect({
    ariaLabel,
    label,
    description,
    error,
    value,
    disabled,
    variant = "field",
    options,
    groups,
    onChange,
  }: Readonly<{
    ariaLabel: string;
    label?: string;
    description?: ReactNode;
    error?: ReactNode;
    value: string;
    disabled?: boolean;
    variant?: "field" | "preference" | "compact";
    options?: readonly PluginSelectOption[];
    groups?: readonly UiSelectGroup[];
    onChange: (nextValue: string) => void;
  }>) {
    const ui = readPluginUi(ctx);
    const resolvedLabel = label ?? ariaLabel;
    if (typeof ui?.Select === "function") {
      return (
        <ui.Select
          label={resolvedLabel}
          value={value}
          onValueChange={onChange}
          {...(groups ? { groups } : { options })}
          variant={variant}
          description={description}
          error={error}
          disabled={disabled}
        />
      );
    }

    const compact = variant === "compact";
    const selectControl = (
      <div
        style={{
          position: "relative",
          display: compact ? "inline-flex" : "flex",
          alignItems: "center",
          width: compact ? "auto" : "100%",
          maxWidth: "100%",
        }}
      >
        <select
          className="buzz-select"
          aria-label={resolvedLabel}
          value={value}
          disabled={disabled}
          onChange={(event: { target: { value: string } }) => {
            onChange(event.target.value);
          }}
          style={{
            appearance: "none",
            WebkitAppearance: "none",
            width: compact ? "auto" : "100%",
            maxWidth: "100%",
            minHeight: compact ? "32px" : "36px",
            padding: compact ? "0 30px 0 12px" : "0 34px 0 12px",
            borderRadius: compact ? "var(--radius-capsule, 999px)" : "var(--radius-control, 8px)",
            border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.14))",
            background: compact
              ? "var(--affordance-subtle, rgba(255, 255, 255, 0.06))"
              : "var(--surface-inset, rgba(255, 255, 255, 0.04))",
            color: disabled
              ? "var(--text-unavailable, rgba(255, 255, 255, 0.4))"
              : "var(--text-standard, inherit)",
            font: "inherit",
            fontSize: "13px",
            lineHeight: 1.4,
            cursor: disabled ? "not-allowed" : "pointer",
            colorScheme: "dark light",
          }}
        >
          {groups
            ? groups.map((group, groupIdx) =>
                group.label ? (
                  <optgroup key={`${group.label}-${groupIdx}`} label={group.label}>
                    {group.options.map((opt) => (
                      <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  group.options.map((opt) => (
                    <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </option>
                  ))
                ),
              )
            : (options ?? []).map((opt) => (
                <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                  {opt.label}
                </option>
              ))}
        </select>
        <ChevronDown />
      </div>
    );

    if (variant === "field" && label) {
      return (
        <UiField label={label} description={description} error={error}>
          {selectControl}
        </UiField>
      );
    }

    return selectControl;
  }

  function ReadinessHint({
    snap,
    openSettings,
    compact = false,
  }: Readonly<{
    snap: AgentProviderSnapshot;
    openSettings?: () => void;
    compact?: boolean;
  }>) {
    if (snap.readiness === "ready") return null;

    const title =
      snap.readiness === "checking"
        ? "Checking Antigravity…"
        : snap.attentionLabel || "Antigravity setup required";
    const description =
      snap.readiness === "checking"
        ? "Checking local agy installation and authentication…"
        : snap.attentionDescription ||
          "Install the Antigravity CLI (agy) and sign in with agy or agy acp --login (or set GEMINI_API_KEY).";

    if (compact) {
      return (
        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-2, 8px)",
            flexWrap: "wrap",
          }}
        >
          <span
            style={{
              fontSize: "13px",
              color: "var(--text-subtle, inherit)",
            }}
          >
            {title}
          </span>
          {snap.readiness === "attention" && openSettings ? (
            <UiButton variant="subtle" size="sm" onClick={openSettings}>
              Set up Antigravity
            </UiButton>
          ) : null}
        </div>
      );
    }

    const actions =
      snap.readiness === "attention" ? (
        <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap" }}>
          {openSettings ? (
            <UiButton variant="subtle" size="sm" onClick={openSettings}>
              Antigravity setup
            </UiButton>
          ) : null}
          <UiButton
            variant="ghost"
            size="sm"
            onClick={() => {
              void provider.check();
            }}
          >
            Recheck
          </UiButton>
        </div>
      ) : undefined;

    const ui = readPluginUi(ctx);
    if (typeof ui?.EmptyState === "function") {
      return (
        <ui.EmptyState
          title={title}
          description={description}
          action={actions}
          level={4}
        />
      );
    }

    return (
      <div
        role="status"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-2, 8px)",
          padding: "var(--space-3, 12px) var(--space-4, 16px)",
          border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.12))",
          borderRadius: "var(--radius-container, 12px)",
        }}
      >
        <div style={{ fontWeight: 600, fontSize: "13px" }}>{title}</div>
        <p
          className="buzz-field-description"
          style={{ margin: 0, color: "var(--text-subtle, inherit)", fontSize: "13px" }}
        >
          {description}
        </p>
        {actions ?? null}
      </div>
    );
  }

  function ModelSelect({
    catalog,
    loading,
    value,
    disabled,
    label,
    variant = "field",
    onSelect,
  }: Readonly<{
    catalog: Models;
    loading: boolean;
    value: string;
    disabled?: boolean;
    label?: string;
    variant?: "field" | "compact";
    onSelect: (nextModelId: string) => void;
  }>) {
    const trimmed = value.trim();
    const defaultModel = catalog.models.find((m) => m.id === catalog.current) ?? catalog.models[0];
    const defaultLabel = defaultModel
      ? `${defaultModel.label} · Default`
      : loading
        ? "Loading models…"
        : "Default";
    const hasCustomValue =
      trimmed.length > 0 && !catalog.models.some((m) => m.id === trimmed);

    const leadingOptions: PluginSelectOption[] = [
      { value: "", label: defaultLabel },
      ...(hasCustomValue ? [{ value: trimmed, label: trimmed }] : []),
    ];
    const families = groupModelsByFamily(catalog.models);
    const useGroups = families.length > 1;
    const groups: readonly UiSelectGroup[] | undefined = useGroups
      ? [
          { label: "", options: leadingOptions },
          ...families.map(([familyName, familyModels]) => ({
            label: familyName,
            separator: true,
            options: familyModels.map((m) => ({ value: m.id, label: m.label })),
          })),
        ]
      : undefined;
    const flatOptions: readonly PluginSelectOption[] = [
      ...leadingOptions,
      ...catalog.models.map((m) => ({ value: m.id, label: m.label })),
    ];

    return (
      <UiSelect
        ariaLabel={label ?? "Model"}
        label={label}
        value={trimmed}
        disabled={disabled}
        variant={variant}
        {...(groups ? { groups } : { options: flatOptions })}
        onChange={onSelect}
      />
    );
  }

  function ThinkingSelect({
    catalog,
    selectedModelId,
    value,
    disabled,
    label,
    variant = "field",
    onSelect,
  }: Readonly<{
    catalog: Models;
    selectedModelId: string;
    value: string;
    disabled?: boolean;
    label?: string;
    variant?: "field" | "compact";
    onSelect: (nextEffortId: string) => void;
  }>) {
    const routeSelected = isRouteModel(selectedModelId);
    const selectedModel = routeSelected ? undefined : findSelectedModel(catalog, selectedModelId);
    const efforts: readonly Effort[] = selectedModel?.efforts ?? [];
    const trimmed = value.trim();
    const effectiveValue =
      !routeSelected && efforts.some((e) => e.id === trimmed) ? trimmed : "";
    const defaultEffort = selectedModel?.effort
      ? efforts.find((e) => e.id === selectedModel.effort)
      : undefined;
    const defaultLabel = routeSelected
      ? "Automatic"
      : efforts.length === 0
        ? selectedModel
          ? "Automatic"
          : "Default"
        : defaultEffort
          ? `${defaultEffort.label} · Default`
          : "Automatic";

    const options: readonly PluginSelectOption[] = [
      { value: "", label: defaultLabel },
      ...efforts.map((effort) => ({ value: effort.id, label: effort.label })),
    ];

    return (
      <UiSelect
        ariaLabel={label ?? "Thinking level"}
        label={label}
        value={effectiveValue}
        disabled={Boolean(disabled || routeSelected || efforts.length === 0)}
        variant={variant}
        options={options}
        onChange={onSelect}
      />
    );
  }

  function CreateModel(props: AgentCreateProps<AntigravityConfig>) {
    const config = readEditableConfig(props.config);
    const snap = useProviderSnapshot();
    const { catalog, loading } = useModelsCatalog(props.agent, config, snap.readiness);

    const ready =
      snap.readiness === "ready" ||
      (snap.readiness !== "attention" && catalog.models.length > 0);

    React.useEffect(() => {
      props.onReadyChange?.(ready);
    }, [ready]);

    const handleModelChange = (nextModelId: string) => {
      const nextEffort = resolveEffortAfterModelChange(catalog, nextModelId, config.effort);
      props.onChange({
        ...config,
        model: nextModelId,
        effort: nextEffort,
      });
    };

    const handleEffortChange = (nextEffortId: string) => {
      props.onChange({
        ...config,
        effort: nextEffortId,
      });
    };

    if (snap.readiness === "attention" && catalog.models.length === 0) {
      return (
        <div data-buzz-ui="">
          <ReadinessHint snap={snap} openSettings={props.openSettings} compact />
        </div>
      );
    }

    return (
      <div
        data-buzz-ui=""
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-2, 8px)",
          flexWrap: "wrap",
        }}
      >
        <ModelSelect
          catalog={catalog}
          loading={loading}
          value={config.model}
          disabled={props.disabled}
          variant="compact"
          onSelect={handleModelChange}
        />
        {props.showEffort ? (
          <ThinkingSelect
            catalog={catalog}
            selectedModelId={config.model}
            value={config.effort}
            disabled={props.disabled}
            variant="compact"
            onSelect={handleEffortChange}
          />
        ) : null}
      </div>
    );
  }

  function CreateThinking(props: AgentCreateProps<AntigravityConfig>) {
    const config = readEditableConfig(props.config);
    const snap = useProviderSnapshot();
    const { catalog } = useModelsCatalog(props.agent, config, snap.readiness);

    return (
      <div data-buzz-ui="">
        <ThinkingSelect
          catalog={catalog}
          selectedModelId={config.model}
          value={config.effort}
          disabled={props.disabled}
          variant="compact"
          onSelect={(nextEffortId) => {
            props.onChange({
              ...config,
              effort: nextEffortId,
            });
          }}
        />
      </div>
    );
  }

  function CreateConfiguration({
    harnessControl,
    rowsOnly,
    onReadyChange,
    agent,
    ...rest
  }: AntigravityCreateConfigurationProps) {
    const config = readEditableConfig(rest.config);
    const snap = useProviderSnapshot();
    const { catalog } = useModelsCatalog(agent, config, snap.readiness);

    const ready =
      snap.readiness === "ready" ||
      (snap.readiness !== "attention" && catalog.models.length > 0);

    React.useEffect(() => {
      onReadyChange?.(ready);
    }, [ready]);

    const rows = (
      <>
        {harnessControl}
        <UiPreferenceRow
          title="Model"
          trailing={
            <CreateModel
              {...rest}
              {...(agent ? { agent } : {})}
              showEffort={false}
              onReadyChange={undefined}
            />
          }
        />
        <UiPreferenceRow
          title="Thinking"
          trailing={
            <CreateThinking
              {...rest}
              {...(agent ? { agent } : {})}
              onReadyChange={undefined}
            />
          }
        />
      </>
    );

    if (rowsOnly) {
      return rows;
    }

    return <UiSettingsGroup layout="rows">{rows}</UiSettingsGroup>;
  }

  function Create(props: AgentCreateProps<AntigravityConfig>) {
    const config = readEditableConfig(props.config);
    const snap = useProviderSnapshot();
    const workspaceValid = isValidWorkspace(config.workspace);
    const agentsMd = useWorkspaceAgentsMd(config.workspace);

    return (
      <div
        data-buzz-ui=""
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-3, 12px)",
        }}
      >
        <ReadinessHint snap={snap} openSettings={props.openSettings} />

        <UiField
          label="Workspace directory (pwd)"
          description="Each agent runs agy acp inside its own folder and automatically loads <pwd>/AGENTS.md."
          error={workspaceValid ? undefined : WORKSPACE_ERROR_TEXT}
        >
          <UiInput
            name="workspace"
            aria-label="Workspace directory (pwd)"
            value={config.workspace}
            placeholder={DEFAULT_CONFIG.workspace}
            disabled={props.disabled}
            onValueChange={(value) => {
              props.onChange({
                ...config,
                workspace: value,
              });
            }}
          />
          <AgentsMdStatus
            status={agentsMd.status}
            checking={agentsMd.checking}
            showPreview={false}
          />
        </UiField>

        <UiSettingsGroup layout="rows">
          <UiSwitchPreferenceRow
            name="minimal-prompt"
            label="Minimal Buzz prompt"
            description={MINIMAL_PROMPT_DESCRIPTION}
            checked={config.minimalPrompt}
            disabled={props.disabled}
            onCheckedChange={(checked) => {
              props.onChange({
                ...config,
                minimalPrompt: checked,
              });
            }}
          />

          <UiSwitchPreferenceRow
            name="skip-default-customizations"
            label="Skip default agy customizations"
            description={SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION}
            checked={!config.includeDefaultCustomizations}
            disabled={props.disabled}
            onCheckedChange={(checked) => {
              props.onChange({
                ...config,
                includeDefaultCustomizations: !checked,
              });
            }}
          />

          <UiSwitchPreferenceRow
            name="sandbox"
            label="Sandbox (--sandbox)"
            description={SANDBOX_DESCRIPTION}
            checked={config.sandbox}
            disabled={props.disabled}
            onCheckedChange={(checked) => {
              props.onChange({
                ...config,
                sandbox: checked,
              });
            }}
          />
        </UiSettingsGroup>

        <UiField label="Instructions" optional>
          <textarea
            className="buzz-textarea"
            aria-label="Instructions"
            rows={4}
            value={config.instructions}
            disabled={props.disabled}
            placeholder="Optional instructions appended alongside <pwd>/AGENTS.md."
            style={{ width: "100%", resize: "vertical" }}
            onChange={(event: { target: { value: string } }) => {
              props.onChange({
                ...config,
                instructions: event.target.value,
              });
            }}
          />
        </UiField>
      </div>
    );
  }

  function SettingsTab(props: AgentViewProps<AntigravityConfig>) {
    const { agent, save, settingsHost, settingsSection } = props;
    const savedConfig = normalizeConfig(agent.config);
    const snap = useProviderSnapshot({ skipAutoCheck: Boolean(agent.protection) });

    const [draft, setDraft] = React.useState<AntigravityConfig>(() => {
      const stored = settingsDrafts.get(agent.key);
      if (!stored) return savedConfig;
      return reconcileDraftWithSaved(stored, savedConfig);
    });
    const [saving, setSaving] = React.useState<boolean>(false);
    const [saveError, setSaveError] = React.useState<string | null>(null);

    React.useEffect(() => {
      let entry = settingsDrafts.get(agent.key);
      if (entry) {
        if (entry.expireTimer !== undefined) {
          clearTimeout(entry.expireTimer);
          entry.expireTimer = undefined;
        }
        entry.activeMounts += 1;
      } else {
        entry = {
          base: savedConfig,
          draft: savedConfig,
          activeMounts: 1,
        };
        settingsDrafts.set(agent.key, entry);
      }

      return () => {
        const current = settingsDrafts.get(agent.key);
        if (!current) return;
        current.activeMounts = Math.max(0, current.activeMounts - 1);
        if (current.activeMounts === 0) {
          if (configsEqual(current.draft, current.base)) {
            if (current.expireTimer !== undefined) {
              clearTimeout(current.expireTimer);
            }
            settingsDrafts.delete(agent.key);
            return;
          }
          if (current.expireTimer !== undefined) {
            clearTimeout(current.expireTimer);
          }
          current.expireTimer = setTimeout(() => {
            const latest = settingsDrafts.get(agent.key);
            if (latest === current && latest.activeMounts === 0) {
              settingsDrafts.delete(agent.key);
            }
          }, SETTINGS_DRAFT_EXPIRE_MS);
          if (typeof current.expireTimer === "object" && "unref" in current.expireTimer) {
            (current.expireTimer as { unref?: () => void }).unref?.();
          }
        }
      };
    }, [agent.key]);

    React.useEffect(() => {
      const stored = settingsDrafts.get(agent.key);
      if (stored) {
        const reconciled = reconcileDraftWithSaved(stored, savedConfig);
        stored.base = savedConfig;
        stored.draft = reconciled;
        setDraft(reconciled);
      } else {
        setDraft(savedConfig);
      }
    }, [
      agent.key,
      savedConfig.model,
      savedConfig.effort,
      savedConfig.instructions,
      savedConfig.workspace,
      savedConfig.scope,
      savedConfig.sandbox,
      savedConfig.minimalPrompt,
      savedConfig.includeDefaultCustomizations,
    ]);

    const { catalog, loading: modelsLoading } = useModelsCatalog(agent, draft, snap.readiness);
    const agentsMd = useWorkspaceAgentsMd(draft.workspace);

    const workspaceValid = isValidWorkspace(draft.workspace);
    const dirty = !configsEqual(draft, savedConfig);
    const hasPendingHostSave = typeof settingsHost?.pendingSave === "function";
    const dirtyForSave = dirty || hasPendingHostSave;
    const canSave = dirtyForSave && workspaceValid && !saving;
    const fullAccess = !draft.sandbox;
    const formId = `antigravity-settings-form-${agent.key}-${settingsSection ?? "all"}`;

    const updateDraft = (patch: Partial<AntigravityConfig>) => {
      setSaveError(null);
      setDraft((prev) => {
        const next: AntigravityConfig = { ...prev, ...patch };
        const existing = settingsDrafts.get(agent.key);
        if (existing) {
          if (existing.expireTimer !== undefined) {
            clearTimeout(existing.expireTimer);
            existing.expireTimer = undefined;
          }
          existing.base = savedConfig;
          existing.draft = next;
        } else {
          settingsDrafts.set(agent.key, {
            base: savedConfig,
            draft: next,
            activeMounts: 1,
          });
        }
        return next;
      });
    };

    const handleReset = () => {
      const existing = settingsDrafts.get(agent.key);
      if (existing) {
        existing.base = savedConfig;
        existing.draft = savedConfig;
      }
      setSaveError(null);
      setDraft(savedConfig);
    };

    const handleSave = async (event?: { preventDefault?: () => void }) => {
      event?.preventDefault?.();
      if (!isValidWorkspace(draft.workspace)) {
        setSaveError(WORKSPACE_ERROR_TEXT);
        return;
      }
      const nextToSave: AntigravityConfig = normalizeConfig(draft);
      const runtimeChanged =
        nextToSave.sandbox !== savedConfig.sandbox ||
        nextToSave.workspace !== savedConfig.workspace ||
        nextToSave.includeDefaultCustomizations !== savedConfig.includeDefaultCustomizations ||
        nextToSave.minimalPrompt !== savedConfig.minimalPrompt;

      setSaving(true);
      setSaveError(null);
      try {
        if (typeof settingsHost?.pendingSave === "function") {
          await settingsHost.pendingSave(nextToSave);
        } else {
          await save(nextToSave);
        }
        const existing = settingsDrafts.get(agent.key);
        if (existing) {
          existing.base = nextToSave;
          existing.draft = nextToSave;
        }
        setDraft(nextToSave);
        if (runtimeChanged) {
          await onRuntimeConfigChanged(agent.key, {
            sandbox: nextToSave.sandbox,
            workspace: nextToSave.workspace,
            includeDefaultCustomizations: nextToSave.includeDefaultCustomizations,
            minimalPrompt: nextToSave.minimalPrompt,
          });
        }
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    };

    const showIdentity = settingsSection === undefined || settingsSection === "identity";
    const showRuntime = settingsSection === undefined || settingsSection === "runtime";
    const HostSaveButton = ctx.agents?.ui?.SaveButton;

    return (
      <form
        id={formId}
        data-buzz-ui=""
        onSubmit={handleSave}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-4, 16px)",
        }}
      >
        {agent.protection ? (
          <p className="buzz-field-error" role="alert" style={{ margin: 0 }}>
            {PROTECTION_UNAVAILABLE}
          </p>
        ) : (
          <ReadinessHint snap={snap} />
        )}

        {showIdentity ? (
          <UiSettingsGroup layout="form">
            {settingsHost?.typeControl ? settingsHost.typeControl(dirty) : null}

            <ModelSelect
              label="Model"
              catalog={catalog}
              loading={modelsLoading}
              value={draft.model}
              disabled={saving}
              onSelect={(nextModelId) => {
                const nextEffort = resolveEffortAfterModelChange(
                  catalog,
                  nextModelId,
                  draft.effort,
                );
                updateDraft({ model: nextModelId, effort: nextEffort });
              }}
            />

            <ThinkingSelect
              label="Thinking"
              catalog={catalog}
              selectedModelId={draft.model}
              value={draft.effort}
              disabled={saving}
              onSelect={(nextEffortId) => {
                updateDraft({ effort: nextEffortId });
              }}
            />

            <UiField
              label="Instructions"
              optional
              description="System instructions appended on every Turn alongside <pwd>/AGENTS.md."
            >
              <textarea
                className="buzz-textarea"
                aria-label="Instructions"
                rows={5}
                value={draft.instructions}
                disabled={saving}
                placeholder="Optional instructions for this agent..."
                style={{ width: "100%", resize: "vertical" }}
                onChange={(event: { target: { value: string } }) => {
                  updateDraft({ instructions: event.target.value });
                }}
              />
            </UiField>
          </UiSettingsGroup>
        ) : null}

        {showRuntime ? (
          <UiSettingsGroup layout="form">
            <UiField
              label="Workspace directory (pwd)"
              description="Local working directory for agy acp (absolute path or ~/...). Changing it starts fresh sessions tied to that directory's AGENTS.md."
              error={workspaceValid ? undefined : WORKSPACE_ERROR_TEXT}
            >
              <UiInput
                name="workspace"
                aria-label="Workspace directory (pwd)"
                value={draft.workspace}
                placeholder={DEFAULT_CONFIG.workspace}
                disabled={saving}
                onValueChange={(value) => {
                  updateDraft({ workspace: value });
                }}
              />
              <AgentsMdStatus
                status={agentsMd.status}
                checking={agentsMd.checking}
                showPreview={true}
              />
            </UiField>

            <UiSelect
              ariaLabel="Session scope"
              label="Session scope"
              description="Determines whether each thread or each channel keeps its own Antigravity ACP session."
              value={draft.scope}
              disabled={saving}
              options={[
                { value: "thread", label: "One session per thread" },
                { value: "channel", label: "One session per channel" },
              ]}
              onChange={(value) => {
                const scope: HarnessScope = value === "channel" ? "channel" : "thread";
                updateDraft({ scope });
              }}
            />

            <UiSwitchPreferenceRow
              name="minimal-prompt"
              label="Minimal Buzz prompt"
              description={MINIMAL_PROMPT_DESCRIPTION}
              checked={draft.minimalPrompt}
              disabled={saving}
              onCheckedChange={(checked) => {
                updateDraft({ minimalPrompt: checked });
              }}
            />

            <UiSwitchPreferenceRow
              name="skip-default-customizations"
              label="Skip default agy customizations"
              description={SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION}
              checked={!draft.includeDefaultCustomizations}
              disabled={saving}
              onCheckedChange={(checked) => {
                updateDraft({ includeDefaultCustomizations: !checked });
              }}
            />

            <UiSwitchPreferenceRow
              name="sandbox"
              label="Sandbox (--sandbox)"
              description={SANDBOX_DESCRIPTION}
              checked={draft.sandbox}
              disabled={saving}
              onCheckedChange={(checked) => {
                updateDraft({ sandbox: checked });
              }}
            />

            {fullAccess ? (
              <p
                className="buzz-field-description"
                role="status"
                style={{ margin: 0 }}
              >
                {FULL_ACCESS_NOTICE}
              </p>
            ) : null}
          </UiSettingsGroup>
        ) : null}

        {saveError ? (
          <p className="buzz-field-error" role="alert" style={{ margin: 0 }}>
            {saveError}
          </p>
        ) : null}

        {HostSaveButton ? (
          <>
            {dirty ? (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <UiButton
                  variant="subtle"
                  type="button"
                  disabled={saving}
                  onClick={handleReset}
                >
                  Reset
                </UiButton>
              </div>
            ) : null}
            <HostSaveButton
              form={formId}
              saving={saving}
              disabled={!canSave}
              dirty={dirtyForSave}
            />
          </>
        ) : (
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-2, 8px)" }}>
            <UiButton
              variant="subtle"
              type="button"
              disabled={!dirty || saving}
              onClick={handleReset}
            >
              Reset
            </UiButton>
            <UiButton
              variant="prominent"
              type="submit"
              loading={saving}
              disabled={!canSave}
            >
              Save
            </UiButton>
          </div>
        )}
      </form>
    );
  }

  function ProviderDefaultControl({ onConfigure }: { onConfigure(): void }) {
    const snap = useProviderSnapshot();
    const defaults = useProviderDefaults();
    const { catalog, loading } = useModelsCatalog(undefined, DEFAULT_CONFIG, snap.readiness);
    const [open, setOpen] = React.useState<boolean>(false);
    const [activeFamily, setActiveFamily] = React.useState<string | null>(null);
    const [activeModelId, setActiveModelId] = React.useState<string | null>(null);
    const [hoveredRow, setHoveredRow] = React.useState<string | null>(null);
    const [saveError, setSaveError] = React.useState<string>("");
    const [anchorRect, setAnchorRect] = React.useState<
      Readonly<{ top: number; bottom: number; left: number; right: number }> | null
    >(null);
    const containerRef = React.useRef<HTMLDivElement | null>(null);
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);

    const families = groupModelsByFamily(catalog.models);
    const selectedModel = findSelectedModel(catalog, defaults.model);
    const modelText =
      loading && catalog.models.length === 0
        ? "Loading…"
        : selectedModel?.label || defaults.model || "Default";
    const suffixText =
      !(loading && catalog.models.length === 0) &&
      defaultsEqual(defaults, DEFAULT_PROVIDER_DEFAULTS) &&
      selectedModel
        ? "· Default"
        : "";
    const effortObj = defaults.effort
      ? selectedModel?.efforts.find((e) => e.id === defaults.effort)
      : undefined;
    const effortText =
      loading && catalog.models.length === 0
        ? ""
        : effortObj?.label || (defaults.effort ? defaults.effort : "Automatic");

    const closeMenu = () => {
      setOpen(false);
      setActiveFamily(null);
      setActiveModelId(null);
      setHoveredRow(null);
    };

    const persist = (next: AntigravityProviderDefaults) => {
      closeMenu();
      if (!saveDefaults) return;
      void saveDefaults(next).then(
        () => setSaveError(""),
        (err) => setSaveError(err instanceof Error ? err.message : String(err)),
      );
    };

    const updateAnchorRect = () => {
      const rect = triggerRef.current?.getBoundingClientRect?.();
      if (rect) {
        setAnchorRect({
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        });
      }
    };

    const activeFamilyModels = activeFamily
      ? families.find(([name]) => name === activeFamily)?.[1] ?? []
      : [];

    React.useEffect(() => {
      if (!open) return undefined;
      if (typeof document === "undefined") return undefined;

      const onPointerDown = (event: MouseEvent) => {
        const target = event.target as Node | null;
        if (target && containerRef.current && containerRef.current.contains(target)) {
          return;
        }
        closeMenu();
      };
      const topRows: Array<Readonly<{ id: string; family: string | null }>> = [
        ...families.map(([familyName]) => ({
          id: `family:${familyName}`,
          family: familyName,
        })),
        { id: "action:reset", family: null },
        { id: "action:configure", family: null },
      ];
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          closeMenu();
          triggerRef.current?.focus?.();
          return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          if (topRows.length === 0) return;
          event.preventDefault();
          const currentIndex = topRows.findIndex((row) => row.id === hoveredRow);
          const step = event.key === "ArrowDown" ? 1 : -1;
          const nextIndex =
            currentIndex === -1
              ? event.key === "ArrowDown"
                ? 0
                : topRows.length - 1
              : (currentIndex + step + topRows.length) % topRows.length;
          const nextRow = topRows[nextIndex];
          setHoveredRow(nextRow.id);
          setActiveFamily(nextRow.family);
          setActiveModelId(null);
          return;
        }
        if (event.key === "ArrowRight") {
          if (activeFamily && activeFamilyModels.length > 0 && !activeModelId) {
            event.preventDefault();
            const firstModel = activeFamilyModels[0];
            setActiveModelId(firstModel.id);
            setHoveredRow(`model:${firstModel.id}`);
          }
          return;
        }
        if (event.key === "ArrowLeft") {
          if (activeModelId) {
            event.preventDefault();
            setActiveModelId(null);
            if (activeFamily) {
              setHoveredRow(`family:${activeFamily}`);
            }
          } else if (activeFamily) {
            event.preventDefault();
            setHoveredRow(`family:${activeFamily}`);
            setActiveFamily(null);
          }
        }
      };
      document.addEventListener("mousedown", onPointerDown, true);
      document.addEventListener("keydown", onKeyDown, true);
      if (typeof window !== "undefined") {
        window.addEventListener("resize", updateAnchorRect);
      }
      document.addEventListener("scroll", updateAnchorRect, true);
      return () => {
        document.removeEventListener("mousedown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        if (typeof window !== "undefined") {
          window.removeEventListener("resize", updateAnchorRect);
        }
        document.removeEventListener("scroll", updateAnchorRect, true);
      };
    }, [open, hoveredRow, activeFamily, activeModelId, families.length, activeFamilyModels.length]);

    const toggleMenu = () => {
      if (open) {
        closeMenu();
        return;
      }
      updateAnchorRect();
      setActiveFamily(null);
      setActiveModelId(null);
      setOpen(true);
    };

    const activeModel = activeModelId
      ? activeFamilyModels.find((m) => m.id === activeModelId) ?? null
      : null;

    const hostUi = readPluginUi(ctx);
    const HostMenu =
      typeof hostUi?.Menu === "function" && hostUi.menuItemKinds === true
        ? hostUi.Menu
        : undefined;
    if (HostMenu) {
      const menuItems: PluginMenuItem[] = [
        ...families.map(([familyName, familyModels]): PluginMenuItem => ({
          kind: "submenu",
          label: familyName,
          items: familyModels.map((model): PluginMenuItem => {
            if (model.efforts.length > 0) {
              const currentRadioValue =
                defaults.model === model.id ? defaults.effort : "__unselected__";
              return {
                kind: "submenu",
                label: model.label,
                items: [
                  {
                    kind: "radio",
                    "aria-label": `${model.label} thinking`,
                    value: currentRadioValue,
                    onValueChange: (effortValue: string) => {
                      persist({ model: model.id, effort: effortValue });
                    },
                    options: [
                      { value: "", label: "Automatic" },
                      ...model.efforts.map((level) => ({
                        value: level.id,
                        label: level.label,
                      })),
                    ],
                  },
                ],
              };
            }
            return {
              kind: "action",
              label: model.label,
              onSelect: () => {
                persist({ model: model.id, effort: "" });
              },
            };
          }),
        })),
        ...(families.length > 0 ? ([{ kind: "separator" }] as const) : []),
        {
          kind: "action",
          label: "Use Antigravity default",
          onSelect: () => persist(DEFAULT_PROVIDER_DEFAULTS),
        },
        {
          kind: "action",
          label: "Edit configuration",
          onSelect: () => onConfigure(),
        },
      ];

      const triggerLabel = [modelText, suffixText, effortText].filter(Boolean).join(" ");
      return (
        <div
          data-buzz-ui=""
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--space-2, 8px)",
          }}
        >
          <HostMenu
            label={triggerLabel}
            aria-label={`Antigravity default model: ${modelText}${suffixText ? ` ${suffixText}` : ""}${effortText ? `, ${effortText}` : ""}`}
            align="end"
            items={menuItems}
          />
          {saveError ? (
            <span role="alert" className="buzz-field-error">
              {saveError}
            </span>
          ) : null}
        </div>
      );
    }

    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const popupWidth = 220;
    const subWidth = 210;
    const effortWidth = 170;

    const baseTop = anchorRect
      ? Math.min(anchorRect.bottom + 6, Math.max(16, vh - 220))
      : 40;
    const level1Left = anchorRect
      ? Math.max(12, Math.min(anchorRect.right - popupWidth, vw - popupWidth - 12))
      : 0;
    const openSubRight = level1Left + popupWidth + subWidth + 16 <= vw;
    const level2Left = openSubRight
      ? level1Left + popupWidth + 4
      : Math.max(12, level1Left - subWidth - 4);
    const openEffortRight = level2Left + subWidth + effortWidth + 16 <= vw;
    const level3Left = openEffortRight
      ? level2Left + subWidth + 4
      : Math.max(12, level2Left - effortWidth - 4);

    const popupBaseStyle = (left: number, width: number, zOffset: number) => ({
      position: (anchorRect ? "fixed" : "absolute") as "fixed" | "absolute",
      top: `${baseTop}px`,
      left: `${left}px`,
      width: `${width}px`,
      maxHeight: `${Math.max(200, vh - baseTop - 20)}px`,
      overflowY: "auto" as const,
      zIndex: `calc(var(--layer-popover, 1000) + ${zOffset})`,
      padding: "4px",
      borderRadius: "var(--radius-panel, 12px)",
      border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.14))",
      background: "var(--surface-popover, #242424)",
      boxShadow: "var(--shadow-md, 0 10px 30px rgba(0, 0, 0, 0.45))",
      color: "var(--text-standard, inherit)",
      display: "flex",
      flexDirection: "column" as const,
      gap: "2px",
    });

    const rowStyle = (highlighted: boolean) => ({
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      width: "100%",
      minHeight: "34px",
      padding: "6px 10px",
      border: 0,
      borderRadius: "var(--radius-control, 8px)",
      background: highlighted
        ? "var(--interaction-row-hover, rgba(255, 255, 255, 0.08))"
        : "transparent",
      color: "var(--text-standard, inherit)",
      font: "inherit",
      fontSize: "13px",
      textAlign: "left" as const,
      cursor: "pointer",
    });

    return (
      <div
        ref={containerRef}
        data-buzz-ui=""
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          gap: "var(--space-2, 8px)",
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          className="buzz-button"
          data-variant="outline"
          data-size="sm"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Antigravity default model: ${modelText}${suffixText ? ` ${suffixText}` : ""}${effortText ? `, ${effortText}` : ""}`}
          onClick={toggleMenu}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            minHeight: "32px",
            padding: "0 10px 0 12px",
            borderRadius: "var(--radius-capsule, 999px)",
            border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.16))",
            background: open
              ? "var(--affordance-subtle-hover, rgba(255, 255, 255, 0.1))"
              : "var(--affordance-subtle, rgba(255, 255, 255, 0.05))",
            color: "var(--text-standard, inherit)",
            font: "inherit",
            fontSize: "13px",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          <span style={{ fontWeight: 500 }}>{modelText}</span>
          {suffixText ? (
            <span style={{ color: "var(--text-subtle, rgba(255, 255, 255, 0.55))" }}>
              {suffixText}
            </span>
          ) : null}
          {effortText ? (
            <span style={{ color: "var(--text-subtle, rgba(255, 255, 255, 0.55))" }}>
              {effortText}
            </span>
          ) : null}
          <CaretDownIcon size={14} />
        </button>

        {open ? (
          <>
            <div
              role="menu"
              aria-label="Antigravity default model"
              className="buzz-menu-popup"
              style={popupBaseStyle(level1Left, popupWidth, 10)}
            >
              {families.map(([familyName]) => {
                const rowId = `family:${familyName}`;
                const isSelectedFamily =
                  Boolean(defaults.model) &&
                  selectedModel !== undefined &&
                  modelFamilyOf(selectedModel) === familyName;
                return (
                  <button
                    key={familyName}
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={activeFamily === familyName}
                    className="buzz-menu-item"
                    style={rowStyle(hoveredRow === rowId || activeFamily === familyName)}
                    onMouseEnter={() => {
                      setHoveredRow(rowId);
                      setActiveFamily(familyName);
                      setActiveModelId(null);
                    }}
                    onClick={() => {
                      setActiveFamily(familyName);
                      setActiveModelId(null);
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      <CheckMarkIcon visible={isSelectedFamily} />
                      <span>{familyName}</span>
                    </span>
                    <CaretRightIcon size={14} />
                  </button>
                );
              })}

              {families.length > 0 ? (
                <div
                  role="separator"
                  style={{
                    height: "1px",
                    margin: "4px 6px",
                    background: "var(--border-standard, rgba(255, 255, 255, 0.12))",
                  }}
                />
              ) : null}

              <button
                type="button"
                role="menuitem"
                className="buzz-menu-item"
                style={rowStyle(hoveredRow === "action:reset")}
                onMouseEnter={() => {
                  setHoveredRow("action:reset");
                  setActiveFamily(null);
                  setActiveModelId(null);
                }}
                onClick={() => persist(DEFAULT_PROVIDER_DEFAULTS)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <CheckMarkIcon visible={defaultsEqual(defaults, DEFAULT_PROVIDER_DEFAULTS)} />
                  <span>Use Antigravity default</span>
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                className="buzz-menu-item"
                style={rowStyle(hoveredRow === "action:configure")}
                onMouseEnter={() => {
                  setHoveredRow("action:configure");
                  setActiveFamily(null);
                  setActiveModelId(null);
                }}
                onClick={() => {
                  closeMenu();
                  onConfigure();
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <CheckMarkIcon visible={false} />
                  <span>Edit configuration</span>
                </span>
              </button>
            </div>

            {activeFamily && activeFamilyModels.length > 0 ? (
              <div
                role="menu"
                aria-label={`${activeFamily} models`}
                className="buzz-menu-popup"
                style={popupBaseStyle(level2Left, subWidth, 11)}
              >
                {activeFamilyModels.map((model) => {
                  const rowId = `model:${model.id}`;
                  const hasEfforts = model.efforts.length > 0;
                  const isCurrentModel = defaults.model === model.id;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      role="menuitem"
                      aria-haspopup={hasEfforts ? "menu" : undefined}
                      aria-expanded={hasEfforts ? activeModelId === model.id : undefined}
                      className="buzz-menu-item"
                      style={rowStyle(hoveredRow === rowId || activeModelId === model.id)}
                      onMouseEnter={() => {
                        setHoveredRow(rowId);
                        setActiveModelId(hasEfforts ? model.id : null);
                      }}
                      onClick={() => {
                        const nextEffort = resolveEffortAfterModelChange(
                          catalog,
                          model.id,
                          defaults.effort,
                        );
                        persist({ model: model.id, effort: nextEffort });
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <CheckMarkIcon visible={isCurrentModel} />
                        <span>{model.label}</span>
                      </span>
                      {hasEfforts ? <CaretRightIcon size={14} /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {activeModel && activeModel.efforts.length > 0 ? (
              <div
                role="menu"
                aria-label={`${activeModel.label} thinking`}
                className="buzz-menu-popup"
                style={popupBaseStyle(level3Left, effortWidth, 12)}
              >
                {[
                  { id: "", label: "Automatic" },
                  ...activeModel.efforts,
                ].map((level) => {
                  const rowId = `effort:${activeModel.id}:${level.id}`;
                  const isCurrentEffort =
                    defaults.model === activeModel.id && defaults.effort === level.id;
                  return (
                    <button
                      key={level.id || "__auto__"}
                      type="button"
                      role="menuitem"
                      className="buzz-menu-item"
                      style={rowStyle(hoveredRow === rowId)}
                      onMouseEnter={() => setHoveredRow(rowId)}
                      onClick={() =>
                        persist({ model: activeModel.id, effort: level.id })
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <CheckMarkIcon visible={isCurrentEffort} />
                        <span>{level.label}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </>
        ) : null}

        {saveError ? (
          <span role="alert" className="buzz-field-error">
            {saveError}
          </span>
        ) : null}
      </div>
    );
  }

  function ProviderDialogBody({ onClose }: { onClose(): void }) {
    const snap = useProviderSnapshot();
    const savedDefaults = useProviderDefaults();
    const version = getVersionText?.() ?? null;
    const { catalog, loading: modelsLoading } = useModelsCatalog(
      undefined,
      DEFAULT_CONFIG,
      snap.readiness,
    );

    const [draft, setDraft] = React.useState<AntigravityProviderDefaults>(() => savedDefaults);
    const [saving, setSaving] = React.useState<boolean>(false);
    const [saveError, setSaveError] = React.useState<string>("");

    React.useEffect(() => {
      setDraft(savedDefaults);
    }, [savedDefaults.model, savedDefaults.effort]);

    const ready = snap.readiness === "ready";
    const checking = snap.readiness === "checking";
    const dirty = !defaultsEqual(draft, savedDefaults);

    const handleSaveDefaults = async (event?: { preventDefault?: () => void }) => {
      event?.preventDefault?.();
      if (!saveDefaults || saving) return;
      setSaving(true);
      setSaveError("");
      try {
        await saveDefaults(draft);
        onClose();
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    };

    const statusHeading = checking
      ? "Checking Antigravity…"
      : snap.attentionLabel || "Antigravity setup required";

    const statusDetail =
      snap.attentionDescription ||
      "Install the Google Antigravity CLI (agy) on your PATH, then sign in with agy or agy acp --login (or launch Buzz with GEMINI_API_KEY).";

    return (
      <div
        data-buzz-ui=""
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          minHeight: "100%",
          gap: "var(--space-6, 24px)",
        }}
      >
        {ready ? (
          <form
            id="antigravity-provider-defaults-form"
            onSubmit={handleSaveDefaults}
            style={{ display: "flex", flexDirection: "column", gap: "var(--space-4, 16px)" }}
          >
            <ModelSelect
              label="Default model"
              catalog={catalog}
              loading={modelsLoading}
              value={draft.model}
              disabled={saving}
              onSelect={(nextModelId) => {
                const nextEffort = resolveEffortAfterModelChange(
                  catalog,
                  nextModelId,
                  draft.effort,
                );
                setDraft({ model: nextModelId, effort: nextEffort });
              }}
            />

            <ThinkingSelect
              label="Default thinking"
              catalog={catalog}
              selectedModelId={draft.model}
              value={draft.effort}
              disabled={saving}
              onSelect={(nextEffortId) => {
                setDraft({ ...draft, effort: nextEffortId });
              }}
            />

            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--space-2, 8px)",
                flexWrap: "wrap",
                fontSize: "13px",
                color: "var(--text-subtle, inherit)",
              }}
            >
              <UiBadge tone="success">Ready</UiBadge>
              <span>
                {`Antigravity CLI${version ? ` ${version}` : ""} · Ready. Reuses your local agy sign-in (never stores API keys).`}
              </span>
            </div>

            {saveError ? (
              <p role="alert" className="buzz-field-error" style={{ margin: 0 }}>
                {saveError}
              </p>
            ) : null}
          </form>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3, 12px)" }}>
            <div
              role={snap.readiness === "attention" ? "alert" : "status"}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--space-2, 8px)",
                flexWrap: "wrap",
              }}
            >
              {snap.readiness === "attention" ? (
                <UiBadge tone="warning">Attention</UiBadge>
              ) : null}
              <p style={{ margin: 0, fontSize: "14px", fontWeight: 600 }}>
                {statusHeading}
              </p>
            </div>
            {!checking ? (
              <>
                <p
                  style={{
                    margin: 0,
                    fontSize: "13px",
                    lineHeight: 1.5,
                    color: "var(--text-subtle, inherit)",
                  }}
                >
                  {statusDetail}
                </p>
                <p
                  style={{
                    margin: 0,
                    fontSize: "13px",
                    lineHeight: 1.5,
                    color: "var(--text-subtle, inherit)",
                  }}
                >
                  Buzz reuses your local <code>agy</code> authentication (<code>agy</code>,{" "}
                  <code>agy acp --login</code>, or <code>GEMINI_API_KEY</code>) and never collects
                  or stores plaintext API keys.
                </p>
              </>
            ) : null}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-2, 8px)" }}>
          <UiButton
            variant="ghost"
            loading={checking}
            disabled={checking || saving}
            onClick={() => {
              void provider.check();
            }}
          >
            Recheck
          </UiButton>
          {ready && dirty ? (
            <>
              <UiButton variant="subtle" disabled={saving} onClick={onClose}>
                Cancel
              </UiButton>
              <UiButton
                variant="prominent"
                type="submit"
                form="antigravity-provider-defaults-form"
                loading={saving}
                disabled={saving}
              >
                Save defaults
              </UiButton>
            </>
          ) : (
            <UiButton variant="prominent" onClick={onClose}>
              Done
            </UiButton>
          )}
        </div>
      </div>
    );
  }

  return {
    Create,
    CreateConfiguration,
    CreateModel,
    CreateThinking,
    SettingsTab,
    ProviderDialogBody,
    ProviderDefaultControl,
    dispose() {
      catalogListeners.clear();
      for (const entry of settingsDrafts.values()) {
        if (entry.expireTimer !== undefined) {
          clearTimeout(entry.expireTimer);
        }
      }
      settingsDrafts.clear();
      sharedCatalog = EMPTY_MODELS;
    },
  };
}
