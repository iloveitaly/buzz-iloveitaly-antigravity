// Vendored type-only @buzz/author contract extracted from block/buzz-app
// (corresponding to Buzz Desktop 1.0.23).
// Runtime capabilities come from the injected Cordis `ctx`; never import
// `@buzz/author` or `react` at runtime.

declare module "@buzz/author" {
  export type ReactNamespace = typeof import("react");
  export type ReactNode = import("react").ReactNode;
  export type ReactElement = import("react").ReactElement;
  export type ComponentType<P = {}> = import("react").ComponentType<P>;

  // ---------------------------------------------------------------------------
  // Manifest & Plugin Module (src/plugins/api.ts)
  // ---------------------------------------------------------------------------

  export type HostCommand = Readonly<{
    id: string;
    program: string;
    args: readonly string[];
    /** Opt-in UTF-8 stdin bound, at most 65536 bytes; absent means no input. */
    maxInputBytes?: number;
    /** Maximum UTF-8 stdout bytes; defaults to 4096, bounded at 1048576. */
    maxOutputBytes?: number;
    artifact?: Readonly<{
      path: string;
      sha256: string;
      siblings?: readonly Readonly<{ name: string; sha256: string }>[];
    }>;
  }>;

  export type HostProcessSpec = Readonly<{
    id: string;
    program: string;
    args?: readonly string[];
    /** Run the copy the app ships, never one on PATH. */
    bundled?: boolean;
    /** The process runs a local agent and may pass `secrets: ["agent-env"]`. */
    agentEnv?: boolean;
    artifact?: Readonly<{
      path: string;
      sha256: string;
      siblings?: readonly Readonly<{ name: string; sha256: string }>[];
    }>;
  }>;

  export type HostCapabilities = Readonly<{
    agentHooks?: readonly string[];
    agentExecution?: readonly string[];
    agentPromptSections?: readonly string[];
    commands?: readonly HostCommand[];
    networkOrigins?: readonly string[];
    secrets?: readonly Readonly<{
      id: string;
      label: string;
      origins: readonly string[];
      header: string;
      scheme: string;
      methods?: readonly ("GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE")[];
      pathPrefixes?: readonly string[];
      requestHeaders?: readonly string[];
    }>[];
    federatedIdentity?: Readonly<{
      authority: string;
      operations: readonly Readonly<{
        method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
        path: string;
      }>[];
    }>;
    processes?: readonly HostProcessSpec[];
    mcp?: boolean;
    files?: boolean;
    managedFiles?: boolean;
    publicImages?: boolean;
    publicPages?: boolean;
    webhookGateway?: boolean;
    deviceSettingWrites?: boolean;
    agentInstructionReads?: boolean;
    /** Derived from an approved `host.processes[].agentEnv` grant in the manifest. */
    agentEnv?: boolean;
  }>;

  export type PluginManifest = Readonly<{
    id: string;
    name: string;
    apiVersion: 1;
    minBuzzVersion?: string;
    description?: string;
    updates?: Readonly<{ defaultEnabled: boolean }>;
    discovery?: Readonly<{
      category?: string;
      tags?: readonly string[];
    }>;
    host?: HostCapabilities;
  }>;

  export type PluginInject =
    | readonly string[]
    | Readonly<{
        required?: readonly string[];
        optional?: readonly string[];
      }>
    | Readonly<Record<string, boolean | Readonly<{ required?: boolean }>>>;

  export type PluginModule = {
    inject?: PluginInject;
    apply: (ctx: Context) => void | Promise<void>;
  };

  // ---------------------------------------------------------------------------
  // Host Service (src/features/host/service.ts)
  // ---------------------------------------------------------------------------

  export type SecretStatus = "saved" | "missing" | "unreadable";

  export type HostSecretEntryResult =
    | Readonly<{ outcome: "saved" | "cancelled" }>
    | Readonly<{ outcome: "error"; error: Error }>;

  export type HostSecretEntryButtonOptions = Readonly<{
    label: string;
    disabled?: boolean;
    onResult(result: HostSecretEntryResult): void;
  }>;

  export type HostSecrets = Readonly<{
    status(slot: string): Promise<SecretStatus>;
    openSettings(slot: string): Promise<void>;
    entryButton(slot: string, options: HostSecretEntryButtonOptions): ReactElement;
    clear(slot: string): Promise<void>;
  }>;

  export type HostRequest = Readonly<{
    url: string;
    method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
    headers?: Readonly<Record<string, string>>;
    body?: string;
    timeoutMs?: number;
    secretSlot?: string;
  }>;

  export type HostResponse = Readonly<{
    status: number;
    headers: Readonly<Record<string, string>>;
    body: string;
  }>;

  export type ProcessProtection = Readonly<{
    readOnlyPaths: readonly string[];
    hiddenPaths: readonly string[];
  }>;

  export type HostProcessOptions = Readonly<{
    /** Follow the arguments the manifest declares. */
    args?: readonly string[];
    /** An absolute directory or one under home written `~/…`; created if missing. */
    cwd?: string;
    /** Added to the app's environment; `null` removes a variable. */
    env?: Readonly<Record<string, string | null>>;
    mcp?: Pick<HostMcpServer, "url" | "headers">;
    protection?: ProcessProtection;
    agentCredential?: boolean;
    protectedAgent?: Readonly<{ pubkey: string; relay: string }>;
    secrets?: readonly ("anthropic-api-key" | "agent-env")[];
    envAgent?: string;
    makeRoom?: Readonly<{ signal: AbortSignal }>;
    onStdout?(data: string): void;
    onStderr?(data: string): void;
  }>;

  export type HostProcess = Readonly<{
    write(data: string): Promise<void>;
    writeStream?(data: AsyncIterable<string>): Promise<void>;
    end(data?: string): Promise<void>;
    kill(): Promise<void>;
    actAs?(agent: Readonly<{ pubkey: string; relay: string }>): Promise<void>;
    toolCredential?(
      agent: Readonly<{ pubkey: string; relay: string }>,
    ): Promise<string | undefined>;
    exited: Promise<number | null>;
  }>;

  /** Answers one JSON-RPC message an agent sent: with the JSON-RPC response,
   * or `undefined` for a notification, which needs none. */
  export type McpHandler = (message: unknown) => Promise<unknown>;

  /** A loopback MCP server (Streamable HTTP) whose messages the plugin answers. */
  export type HostMcpServer = Readonly<{
    /** `http://127.0.0.1:<port>/mcp` */
    url: string;
    headers: readonly Readonly<{ name: string; value: string }>[];
    close(): Promise<void>;
    closed: Promise<void>;
  }>;

  /** ACP HTTP MCP server descriptor passed in `session/new` / `session/resume`. */
  export type McpServer = Readonly<{
    type: "http";
    name: string;
    url: string;
    headers: HostMcpServer["headers"];
  }>;

  export type HostMcpOptions = Readonly<{ sharedSession?: boolean }>;

  export type HostListedFile = Readonly<{ path: string; mtimeMs: number }>;

  export type HostFileStat = Readonly<{
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    fileId: string;
  }>;

  export type HostFilePage = Readonly<{
    bytes: Uint8Array;
    size: number;
    prefixSha256?: string;
  }>;

  export type HostSavedBytes = Readonly<{
    path: string;
    size: number;
    sha256: string;
    expiresAt: number;
    releaseAfterSend?: true;
  }>;

  export type HostRetrieveFileRequest = Readonly<{
    url: string;
    maxBytes: number;
    timeoutMs?: number;
  }>;

  export type HostRetrievedFile = Readonly<{
    status: number;
    file?: HostSavedBytes;
    type?: string;
    location?: string;
  }>;

  export type HostPlatform = Readonly<{ os: string; arch: string }>;

  export interface Host {
    runCommand(id: string, input?: string): Promise<string | null>;
    spawn?: (id: string, options?: HostProcessOptions) => Promise<HostProcess>;
    onProcessLimit?: (stopIdle: () => Promise<boolean>) => () => void;
    serveMcp?: (
      handler: McpHandler,
      options?: HostMcpOptions,
    ) => Promise<HostMcpServer>;
    readFile?: (
      path: string,
      options?: Readonly<{ cwd?: string }>,
    ) => Promise<Uint8Array>;
    listFiles?: (
      dir: string,
      options: Readonly<{ suffix: string }>,
    ) => Promise<readonly HostListedFile[]>;
    stat?: (path: string) => Promise<HostFileStat>;
    readFilePage?: (
      path: string,
      start: number,
      end: number,
      verifiedPrefix?: string,
    ) => Promise<HostFilePage>;
    listEntries?: (dir: string) => Promise<readonly string[]>;
    readLink?: (path: string) => Promise<string | null>;
    resolveDirectory?: (
      path: string,
      options?: Readonly<{ create?: boolean }>,
    ) => Promise<string>;
    probeDirectory?: (path: string) => Promise<string | null>;
    retrieveFile?: (
      input: HostRetrieveFileRequest,
    ) => Promise<HostRetrievedFile>;
    platform?: () => Promise<HostPlatform>;
    request(input: HostRequest): Promise<HostResponse>;
    secrets?: HostSecrets;
    writeClipboardText?: (text: string) => Promise<void>;
  }

  // ---------------------------------------------------------------------------
  // Plugin UI Primitives (src/features/plugin-ui/contract.ts)
  // ---------------------------------------------------------------------------

  export type PluginButtonProps = Readonly<{
    children?: ReactNode;
    variant?: "prominent" | "subtle" | "ghost" | "destructive" | undefined;
    size?: "sm" | "md" | undefined;
    loading?: boolean | undefined;
    disabled?: boolean | undefined;
    type?: "button" | "submit" | "reset" | undefined;
    form?: string | undefined;
    onClick?: (() => void) | undefined;
    title?: string | undefined;
    "aria-label"?: string | undefined;
  }>;

  export type PluginInputProps = Readonly<{
    value?: string | undefined;
    defaultValue?: string | undefined;
    onValueChange?: ((value: string) => void) | undefined;
    type?: "text" | "password" | undefined;
    placeholder?: string | undefined;
    name?: string | undefined;
    id?: string | undefined;
    disabled?: boolean | undefined;
    readOnly?: boolean | undefined;
    maxLength?: number | undefined;
    "aria-label"?: string | undefined;
  }>;

  export type PluginFieldProps = Readonly<{
    label: ReactNode;
    description?: ReactNode;
    error?: ReactNode;
    optional?: boolean | undefined;
    children?: ReactNode;
  }>;

  export type PluginSwitchProps = Readonly<
    {
      checked?: boolean | undefined;
      defaultChecked?: boolean | undefined;
      onCheckedChange?: ((checked: boolean) => void) | undefined;
      disabled?: boolean | undefined;
      name?: string | undefined;
      id?: string | undefined;
    } & (
      | { label: string; "aria-label"?: undefined }
      | { label?: undefined; "aria-label": string }
    )
  >;

  export type PluginDialogProps = Readonly<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: ReactNode;
    description?: ReactNode;
    children?: ReactNode;
    actions?: ReactNode;
    size?: "compact" | "default" | undefined;
    dismissOnOutsideClick?: boolean | undefined;
    preventClose?: boolean | undefined;
  }>;

  export type PluginMenuAction = Readonly<{
    kind?: "action" | undefined;
    label: string;
    description?: string | undefined;
    onSelect: () => void;
    tone?: "default" | "destructive" | undefined;
    disabled?: boolean | undefined;
  }>;

  export type PluginMenuCheckbox = Readonly<{
    kind: "checkbox";
    label: string;
    description?: string | undefined;
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    disabled?: boolean | undefined;
  }>;

  export type PluginMenuRadioGroup = Readonly<{
    kind: "radio";
    label?: string | undefined;
    "aria-label"?: string | undefined;
    value: string;
    onValueChange: (value: string) => void;
    options: readonly Readonly<{
      value: string;
      label: string;
      description?: string | undefined;
      disabled?: boolean | undefined;
    }>[];
  }>;

  export type PluginMenuGroup = Readonly<{
    kind: "group";
    label: string;
    items: readonly PluginMenuItem[];
  }>;

  export type PluginMenuSubmenu = Readonly<{
    kind: "submenu";
    label: string;
    items: readonly PluginMenuItem[];
    disabled?: boolean | undefined;
  }>;

  export type PluginMenuSeparator = Readonly<{ kind: "separator" }>;
  export type PluginMenuNote = Readonly<{ kind: "note"; text: string }>;

  export type PluginMenuItem =
    | PluginMenuAction
    | PluginMenuCheckbox
    | PluginMenuRadioGroup
    | PluginMenuGroup
    | PluginMenuSubmenu
    | PluginMenuSeparator
    | PluginMenuNote;

  export type PluginMenuProps = Readonly<
    {
      items: readonly PluginMenuItem[];
      icon?: ReactElement | undefined;
      disabled?: boolean | undefined;
      align?: "start" | "end" | undefined;
      tooltip?: string | ReactElement | false | undefined;
    } & (
      | { label: string; "aria-label"?: string | undefined }
      | { label?: undefined; "aria-label": string }
    )
  >;

  export type PluginSelectOption = Readonly<{
    value: string;
    label: string;
    description?: ReactNode;
    disabled?: boolean | undefined;
  }>;

  export type PluginSelectProps = Readonly<{
    label: string;
    value: string;
    onValueChange: (value: string) => void;
    options?: readonly PluginSelectOption[] | undefined;
    groups?:
      | readonly Readonly<{
          label: string;
          separator?: boolean | undefined;
          options: readonly PluginSelectOption[];
        }>[]
      | undefined;
    variant?: "field" | "preference" | "compact" | undefined;
    description?: ReactNode;
    error?: ReactNode;
    placeholder?: string | undefined;
    disabled?: boolean | undefined;
    name?: string | undefined;
  }>;

  export type PluginSettingsGroupProps = Readonly<{
    children?: ReactNode;
    layout?: "rows" | "form" | "cards" | undefined;
  }>;

  export type PluginPreferenceRowProps = Readonly<{
    title: ReactNode;
    subtitle?: ReactNode;
    icon?: ReactNode;
    trailing?: ReactNode;
    onClick?: (() => void) | undefined;
    loading?: boolean | undefined;
    feedback?: ReactNode;
    controlId?: string | undefined;
    tone?: "default" | "danger" | undefined;
    disabled?: boolean | undefined;
    "aria-label"?: string | undefined;
  }>;

  export type PluginSwitchPreferenceRowProps = Readonly<{
    label: string;
    description?: string | undefined;
    icon?: ReactNode;
    feedback?: ReactNode;
    checked?: boolean | undefined;
    defaultChecked?: boolean | undefined;
    onCheckedChange?: ((checked: boolean) => void) | undefined;
    disabled?: boolean | undefined;
    name?: string | undefined;
    id?: string | undefined;
    "aria-label"?: string | undefined;
  }>;

  export type PluginEmptyStateProps = Readonly<{
    title: string;
    description?: ReactNode;
    icon?: ReactNode;
    action?: ReactNode;
    level?: 3 | 4 | undefined;
    frame?: "card" | "none" | undefined;
  }>;

  export type PluginLoadingRegionProps = Readonly<{
    pending: boolean;
    label: ReactNode;
    children?: ReactNode | ((showPending: boolean) => ReactNode);
    feedback?: ReactNode;
    statusVisibility?: "visible" | "screen-reader" | undefined;
  }>;

  export type BadgeTone = "neutral" | "success" | "warning" | "danger";

  export type PluginBadgeProps = Readonly<{
    children?: ReactNode;
    tone?: BadgeTone | undefined;
  }>;

  export type PluginAccordionItem = Readonly<{
    value: string;
    title: ReactNode;
    label?: string | undefined;
    content?: ReactNode;
  }>;

  export type PluginAccordionProps = Readonly<{
    items: readonly PluginAccordionItem[];
    value?: readonly string[] | undefined;
    defaultValue?: readonly string[] | undefined;
    onValueChange?: ((value: string[]) => void) | undefined;
    variant?: "default" | "settings" | "form" | "section" | undefined;
    headingLevel?: 2 | 3 | undefined;
    keepMounted?: boolean | undefined;
  }>;

  export type PluginValueChipProps = Readonly<{
    children?: ReactNode;
    icon?: ReactNode;
    label?: string | undefined;
    title?: string | undefined;
  }>;

  export type PluginSettingsGroupExpandProps = Readonly<{
    open: boolean;
    children?: ReactNode;
  }>;

  export type PluginRelativeTimeProps = Readonly<{
    /** Unix seconds. */
    time: number;
    format?: "long" | "short" | undefined;
  }>;

  type PluginUiControl<Props> = ((props: Props) => ReactElement | null) | undefined;

  export type PluginUi = Readonly<{
    Button: (props: PluginButtonProps) => ReactElement;
    Input: (props: PluginInputProps) => ReactElement;
    Field: (props: PluginFieldProps) => ReactElement;
    Switch: (props: PluginSwitchProps) => ReactElement;
    Dialog: (props: PluginDialogProps) => ReactElement;
    Menu?: PluginUiControl<PluginMenuProps>;
    menuItemKinds?: true | undefined;
    Badge?: PluginUiControl<PluginBadgeProps>;
    Select?: PluginUiControl<PluginSelectProps>;
    SettingsGroup?: PluginUiControl<PluginSettingsGroupProps>;
    SettingsGroupExpand?: PluginUiControl<PluginSettingsGroupExpandProps>;
    PreferenceRow?: PluginUiControl<PluginPreferenceRowProps>;
    SwitchPreferenceRow?: PluginUiControl<PluginSwitchPreferenceRowProps>;
    EmptyState?: PluginUiControl<PluginEmptyStateProps>;
    LoadingRegion?: PluginUiControl<PluginLoadingRegionProps>;
    Accordion?: PluginUiControl<PluginAccordionProps>;
    ValueChip?: PluginUiControl<PluginValueChipProps>;
    RelativeTime?: PluginUiControl<PluginRelativeTimeProps>;
  }>;

  // ---------------------------------------------------------------------------
  // Agent Storage, Config Sync, Carry & Transcript
  // ---------------------------------------------------------------------------

  export type AgentKey = string;

  export type AgentStore = Readonly<{
    keys(): readonly string[];
    get(key: string): string | null;
    read(key: string): Promise<string | null>;
    scan(prefix: string): Promise<Record<string, string>>;
    set(key: string, value: string | null): Promise<void>;
    add(key: string, value: string): Promise<string>;
  }>;

  export type SettingRule = "string" | readonly string[];
  export type SettingsSchema = Readonly<Record<string, SettingRule>>;

  export type SessionScope = "thread" | "channel" | "community";
  export type HarnessScope = "thread" | "channel";

  export type Carry = Readonly<{
    instructions?: string;
    workspace?: string;
    sessionScope?: SessionScope;
  }>;

  export type PromptSection = Readonly<{ tag: string; body: string }>;

  export type ToolDiff = { path: string; oldText?: string; newText: string };

  export type ToolItem = {
    id: string;
    at: number;
    type: "tool";
    toolCallId: string;
    title: string;
    kind: string;
    status: string;
    input: string;
    output: string;
    diffs: ToolDiff[];
    paths: string[];
    completedAt?: number;
    truncated: boolean;
    permission?: { options: string[]; outcome?: string };
    children?: TranscriptItem[];
    childrenLabel?: string;
  };

  export type TranscriptItem =
    | { id: string; at: number; type: "system"; sections: PromptSection[] }
    | {
        id: string;
        at: number;
        type: "prompt";
        text: string;
        author?: string;
        authorPubkey?: string;
        sections: PromptSection[];
        steer: boolean;
      }
    | {
        id: string;
        at: number;
        type: "message" | "thought";
        text: string;
        messageId?: string;
        posted?: boolean;
      }
    | ToolItem
    | {
        id: string;
        at: number;
        type: "plan";
        entries: { content: string; status: string }[];
      }
    | { id: string; at: number; type: "status"; text: string };

  export type TranscriptTurn = {
    turnId: string;
    channelId: string | null;
    threadRootId: string | null | undefined;
    where?: string;
    source?: string;
    triggeringEventIds: string[];
    sessionId?: string;
    newSession: boolean;
    continued?: boolean;
    config: string[];
    startedAt: number;
    endedAt?: number;
    outcome?: string;
    error?: string;
    stopReason?: string;
    context?: { used: number; size: number };
    partial: boolean;
    items: TranscriptItem[];
  };

  export type Transcript = Readonly<{
    turns: readonly TranscriptTurn[];
  }>;

  export type TranscriptProps<T extends Transcript = Transcript> = {
    agent: AgentViewProps["agent"];
    read: (signal: AbortSignal) => Promise<T | undefined>;
    readLatest?: (
      signal: AbortSignal,
      held: readonly TranscriptTurn[],
    ) => Promise<readonly TranscriptTurn[] | undefined>;
    readKey: string;
    readAgain?: string;
    onRefreshRequested?: () => void;
    working: boolean;
    refreshWhileWorking?: boolean;
    reading: string;
    missing: ReactNode;
    failed: string;
    notes?: (transcript: T) => ReactNode;
    openConversation?: AgentViewProps["openConversation"];
  };

  export type PanelSubviewProps = {
    title: string;
    backLabel: string;
    onBack(options?: { keepOwner?: boolean }): void;
    children: ReactNode;
  };

  export type OpenTranscriptRequest<T> = {
    initial: T | undefined;
    searching?: boolean | undefined;
    opening: number;
    done(): void;
  };

  export type OpenTranscriptResult<T> = {
    open: T | undefined;
    show(row: T): void;
    back(options?: { keepOwner?: boolean }): void;
  };

  // ---------------------------------------------------------------------------
  // Harness Kit (src/features/agent-harness/kit.ts)
  // ---------------------------------------------------------------------------

  export type HarnessConversation = Readonly<{
    key: string;
    channel: string;
    root?: string;
    sourceRoot?: string;
    topLevel: boolean;
    where: string;
  }>;

  export type HarnessPrompt = Readonly<{
    text: string;
    cursor: string;
    restore(): void;
  }>;

  export type TurnFolderErrorCode =
    | "assigned-folder-unavailable"
    | "fallback-workspace-unavailable"
    | "fallback-target-changed"
    | "fallback-session-unavailable";

  export type TurnFolder = Readonly<{
    cwd: string;
    home?: string;
    fallback?: true;
  }>;

  export type ConversationFolderFallback = Readonly<{
    folder?: TurnFolder;
  }>;

  export type HarnessKit = Readonly<{
    conversation(
      delivery: Delivery,
      scope: HarnessScope,
    ): Promise<HarnessConversation | undefined>;
    systemPrompt(
      delivery: Delivery,
      options: Readonly<{
        scope: HarnessScope;
        cwd: string;
        workspace?: string;
        instructions: string;
        tools?: boolean;
        conversation?: HarnessConversation;
      }>,
    ): Promise<string>;
    turnPrompt(
      delivery: Delivery,
      conversation: HarnessConversation,
      options?: Readonly<{ cursor?: string }>,
    ): Promise<HarnessPrompt>;
    standalonePrompt(agent: AgentHandle, text: string): string;
    tools(
      agent: AgentHandle,
      conversation?: HarnessConversation,
      options?: Readonly<{
        read?(path: string): Promise<Uint8Array>;
        workspaceAccess?: true;
        contextTokens?: () => number | undefined;
      }>,
    ): McpHandler;
    resolveConversationFolder?(
      delivery: Delivery,
      conversation: HarnessConversation,
      options: Readonly<{
        assigned?: string;
        workspace: string;
        probe: (path: string) => Promise<string | null>;
      }>,
    ): Promise<ConversationFolderFallback | undefined>;
    reply(
      agent: AgentHandle,
      conversation: HarnessConversation,
      text: string,
      options?: Readonly<{ notifyOwner?: boolean; modelUnavailable?: string }>,
    ): Promise<void>;
  }>;

  // ---------------------------------------------------------------------------
  // Agents Service & AgentType (src/features/agents/service.ts)
  // ---------------------------------------------------------------------------

  export type RelayEvent = Readonly<{
    id: string;
    pubkey: string;
    created_at: number;
    kind: number;
    tags: readonly (readonly string[])[];
    content: string;
    sig: string;
  }>;

  export type AgentPlace = "here" | "hosted" | "elsewhere";

  export type Agent<Config = unknown> = Readonly<{
    key: AgentKey;
    pubkey: string;
    name: string;
    picture?: string;
    type: string;
    owner: string;
    relay: string;
    place: AgentPlace;
    unfinished?: true;
    archiveUnchecked?: true;
    deleting?: true;
    protection?: unknown;
    protectionRevision?: number;
    executionBinding?: unknown;
    attention: Readonly<Record<string, unknown>>;
    skipped: Readonly<Record<string, unknown>>;
    timers: Readonly<Record<string, unknown>>;
    attentionEnabled: boolean;
    config: Config;
    configBase?: unknown;
    configProblem?: string;
  }>;

  export type AgentSettingsHost = Readonly<{
    typeControl?: (dirty: boolean, action?: ReactNode) => ReactNode;
    pendingSave?: (config?: unknown) => Promise<void>;
    proposedModelOrEffort?: boolean;
    proposedVoice?: boolean;
  }>;

  export type AgentConversation = Readonly<{
    channelId: string;
    rootId?: string;
    invocation?: true;
  }>;

  export type TranscriptRequest = Readonly<{ opening: number; done(): void }>;

  export type AgentViewProps<Config = unknown> = {
    agent: Agent<Config>;
    conversation?: AgentConversation;
    initialTranscript?: TranscriptRequest;
    close?: () => void;
    openConversation?: (channelId: string, threadRootId?: string) => void;
    save(config: Config, options?: { base: unknown }): Promise<void>;
    settingsHost?: AgentSettingsHost;
    settingsSection?: "identity" | "runtime";
  };

  export type TabProps<Config = unknown> = AgentViewProps<Config>;

  export type AgentCreateProps<Config = unknown> = {
    agent?: Agent<Config>;
    openSettings?: () => void;
    modelAppearance?: "glass-ghost" | "inverted";
    onReadyChange?: (ready: boolean) => void;
    showEffort?: boolean;
    config: Config;
    onChange(config: Config, options?: { suggested?: boolean }): void;
    disabled: boolean;
  };

  export type CreateProps<Config = unknown> = AgentCreateProps<Config>;

  export type AgentTab<Config = unknown> = Readonly<{
    id: string;
    title: string;
    role?: "settings" | "activity";
    splitSettings?: boolean;
    reconcilesConfig?: boolean;
    component: ComponentType<AgentViewProps<Config>>;
  }>;

  export type AgentSession = Readonly<{
    channelId: string;
    root?: string;
    community?: true;
    at?: number;
    status?: string;
  }>;

  export type SessionInfo = AgentSession;

  export type AgentSessions = Readonly<{
    list(agent: AgentKey): readonly AgentSession[];
    ready?(agent: AgentKey, conversation: string): Promise<void>;
    history?(agent: Agent, conversation: string): Promise<boolean>;
    subscribe(listener: () => void): () => void;
  }>;

  export type AgentHandle = Readonly<{
    key: AgentKey;
    protection?: unknown;
    pubkey: string;
    relay: string;
    name: string;
    owner: string;
    isRoutedSubthread?(channel: string, root: string): boolean;
    quietOwnerMentions?(
      channel: string,
      root?: string,
    ): Readonly<{ hint?: string }> | undefined;
    publish(
      event: Readonly<{
        kind: number;
        content: string;
        tags: readonly (readonly string[])[];
      }>,
      check?: () => void,
      options?: unknown,
    ): Promise<RelayEvent>;
    query(filters: readonly object[]): Promise<RelayEvent[]>;
    effectiveEdit(id: string, channel: string): Promise<RelayEvent>;
    searchProfiles(
      query: string,
      limit: number,
    ): Promise<RelayEvent[] | undefined>;
    upload(data: string, mime: string): Promise<unknown>;
    media(url: string): Promise<unknown>;
    gitAuth(owner: string, repo: string): Promise<unknown>;
    remember(
      slug: string,
      body: string | null,
      after: number,
    ): Promise<RelayEvent>;
    notes?(channelId: string, root?: string): readonly string[];
    restoreNotes?(
      channelId: string,
      notes: readonly string[],
      root?: string,
    ): void;
    promptSections?(channelId?: string, root?: string): unknown;
    attention: unknown;
  }>;

  export type ConversationWake = Readonly<
    {
      channel: string;
      root?: string;
      topLevel?: true;
      text: string;
      id: string;
      at: number;
    } & (
      | { type: "plugin"; plugin: string }
      | { type: "plugin"; from: unknown }
      | { type: "attention" }
    )
  >;

  export type Trigger =
    | Readonly<{ type: "mention"; event: RelayEvent; resumed?: true }>
    | ConversationWake
    | Readonly<{
        type: "watch" | "catch-up" | "source" | "timer";
        [key: string]: unknown;
      }>;

  export type StandaloneTurn<Config = unknown> = Readonly<{
    delivery: Delivery<Config>;
    key: string;
    signal: AbortSignal;
    prompt(): Promise<string | undefined>;
  }>;

  export type TurnPick = Readonly<{ model?: string; effort?: string }>;

  export type TurnResult = Readonly<{
    ok: boolean;
    error?: string;
    errorCode?: TurnFolderErrorCode;
    signedOut?: boolean;
    connectionLost?: boolean;
  }>;

  export type Delivery<Config = unknown> = Readonly<{
    trigger: Trigger;
    channelId?: string;
    agent: AgentHandle;
    config: Config;
    revisions?: readonly string[];
    synced?: Readonly<Record<string, string>>;
    model?: string;
    effort?: string;
    route?: () => Promise<TurnPick | undefined>;
    team?: string;
    signal: AbortSignal;
    workingUntil(done: PromiseLike<unknown>): void;
    step?(tool: string, target?: string, origin?: "buzz"): void;
    action?(eventId: string, observedAt?: number): void;
    ignored?(refusal?: unknown): void;
    acknowledged?(input?: Readonly<{ steering?: true }>): void;
    accepted?(): void;
    superseded?(): void;
    interruptible?(stop: () => Promise<void>): void;
    named?(title: string): void;
    wakeText?(): Promise<string | undefined>;
    current(): boolean;
  }>;

  export type Effort = Readonly<{ id: string; label: string }>;

  export type SessionAction = "compact" | "new";
  export type SessionControlAction = SessionAction | "interrupt";

  export type SessionPlace = Readonly<{
    channelId: string;
    root?: string;
    community?: true;
    isolated?: true;
  }>;

  export type SessionState = "idle" | "active" | "compacting" | "unavailable";

  export type SessionControls<Config = unknown> = {
    scope(agent: Agent<Config>): SessionScope;
    state(agent: Agent<Config>, place: SessionPlace): SessionState;
    run(
      agent: Agent<Config>,
      place: SessionPlace,
      action: SessionControlAction,
      reset?: (change: () => Promise<void>) => Promise<void>,
    ): Promise<void>;
    subscribe(listener: () => void): () => void;
  };

  export type AgentMigrationSetting = Readonly<{
    id: string;
    label: string;
    isOverride: boolean;
    unchangedKey?: string;
  }>;

  export type AgentModelResolution = Readonly<
    | {
        value: string;
        source: "configured" | "device" | "provider" | "recommended";
      }
    | {
        unavailable:
          | "not-loaded"
          | "unknown"
          | "remote"
          | "unsupported"
          | "execution-unavailable";
      }
  >;

  export type AgentModelSettingsContext = Readonly<{
    execution: "local" | "remote" | "unavailable";
    synced?: Readonly<Record<string, string>>;
  }>;

  export type AgentModelSetting = Readonly<
    (
      | { source: "configured"; value: string }
      | { source: "default" | "recommended" | "unavailable" }
    ) & { resolved?: AgentModelResolution }
  >;

  export type AgentModelSettings = Readonly<{
    model: AgentModelSetting;
    effort: AgentModelSetting;
    provider?: AgentModelSetting;
  }>;

  export type AgentSettingsProposalSupport = Readonly<{
    voice?: true;
    apps?: true;
    compactAt?: true | "unprotected";
    adapterModelAndEffort?: true;
    resolveRecommended?(): Promise<unknown>;
  }>;

  export type TokenCounts = Readonly<{
    input?: number;
    prompt?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite1h?: number;
  }>;

  export type UsageObservation = Readonly<{
    requestId?: string;
    at: number;
    model: string;
    tokens: TokenCounts;
    cost?: Readonly<{ usd: number; source: string }>;
  }>;

  export type SessionUsage = Readonly<{
    id: string;
    launcherSessionId?: string;
    revision: string;
    gaps: readonly string[];
    channelId?: string;
    root?: string;
    title?: string;
    wake?: string;
    startedAt: number;
    lastAt: number;
    observations: readonly UsageObservation[];
  }>;

  export type Model = Readonly<{
    id: string;
    label: string;
    efforts: readonly Effort[];
    effort?: string;
    resolvedModel?: string;
  }>;

  export type Models = Readonly<{
    current: string;
    models: readonly Model[];
    sendDefaults?: boolean;
  }>;

  export type AgentProviderSnapshot = Readonly<{
    readiness: "checking" | "ready" | "attention";
    attentionLabel?: string | null;
    attentionDescription?: string;
    blocking?: boolean;
  }>;

  export type AgentProvider = Readonly<{
    snapshot(): AgentProviderSnapshot;
    subscribe(listener: () => void): () => void;
    check(): void | Promise<void>;
    attentionAction?: (() => void) | undefined;
    DialogBody: ComponentType<{ onClose(): void }>;
    DefaultControl?: ComponentType<{ onConfigure(): void }>;
  }>;

  export type AgentType<Config = unknown> = {
    readonly supportsGuardedWake?: true;
    conversationAddsAttention?: true;
    id: string;
    title: string;
    description?: string;
    icon?: ComponentType<{
      size?: number | string;
      "aria-hidden"?: boolean;
      [key: string]: unknown;
    }>;
    defaults(): Readonly<{
      config: Config;
      attention?: Readonly<Record<string, unknown>>;
    }>;
    adopt?(carry: Carry, config: Config): Config;
    carry?(config: Config): Carry;
    readModelSettings?(
      config: Config,
      context?: AgentModelSettingsContext,
    ): AgentModelSettings;
    settingsProposal?: AgentSettingsProposalSupport;
    describeMigration?(config: Config): readonly AgentMigrationSetting[];
    migrationWarning?: string;
    summary?(agent: Agent<Config>): string;
    Peek?: ComponentType<{ agent: Agent<Config> }>;
    Create?: ComponentType<AgentCreateProps<Config>>;
    CreateConfiguration?: ComponentType<
      AgentCreateProps<Config> & {
        harnessControl: ReactNode;
        rowsOnly?: boolean;
        onReadyChange?: (ready: boolean) => void;
      }
    >;
    CreateModel?: ComponentType<AgentCreateProps<Config>>;
    createModelReportsReadiness?: boolean;
    CreateThinking?: ComponentType<AgentCreateProps<Config>>;
    provider?: AgentProvider;
    tabs?: readonly AgentTab<Config>[];
    sessions?: AgentSessions;
    models?(agent: Agent<Config>): Models | Promise<Models>;
    sessionControls?: SessionControls<Config>;
    usage?(
      agent: Agent<Config>,
      options: Readonly<{
        since: number;
        signal: AbortSignal;
        partial?: (sessions: readonly SessionUsage[]) => void;
        waiting?: boolean;
      }>,
    ): Promise<readonly SessionUsage[]>;
    usageDays?: number;
    syncedSettings?: Readonly<{
      schema: SettingsSchema;
      withSynced(
        config: Config,
        settings: Readonly<Record<string, string>>,
      ): Config;
    }>;
    invocationRouting?: true;
    conversationFolders?: true;
    turnFolderFallback?: true;
    conversationSections?: true;
    notes?: true;
    skillFolders?: readonly string[];
    protectionUnavailable?: string;
    retire?(key: string): Promise<void>;
    run?(delivery: Delivery<Config>): void | Promise<void>;
    runOnce?(turn: StandaloneTurn<Config>): Promise<TurnResult>;
    readFile?(
      agent: Agent<Config>,
      path: string,
      signal: AbortSignal,
    ): Promise<Uint8Array>;
    timeoutMs?: number;
    resumes?: boolean;
    credentialsRenewed?(
      listener: (covers?: (agent: AgentKey) => boolean) => void,
    ): () => void;
  };

  export type AgentSaveButtonProps = Readonly<{
    form: string;
    saving: boolean;
    disabled: boolean;
    dirty?: boolean;
  }>;

  export type AgentsSnapshot = Readonly<{
    status: "unavailable" | "loading" | "ready" | "error";
    agents: readonly Agent[];
    running: readonly Agent[];
    interrupted: readonly Agent[];
    resumedAutomatically?: boolean;
    agentsRead?: boolean;
    error?: string;
  }>;

  export type AgentInstructionBlock = Readonly<
    { text: string; section: string } & (
      | { kind: "canvas"; writer: "owner" | "agent" }
      | { kind: "agent" }
      | { kind: "team"; teams: readonly Readonly<{ id: string; name: string }>[] }
      | { kind: "memory" }
      | { kind: "plugin" | "conversation"; plugin: Readonly<{ id: string; name: string }> }
    )
  >;

  export type AgentInstructionSection = Readonly<{ id: string; title: string }>;

  export type AgentInstructionBlocks =
    | Readonly<{ place: "elsewhere" }>
    | Readonly<{
        place: "here";
        blocks: readonly AgentInstructionBlock[];
        solo: boolean;
        canvasKnown: boolean;
        memory: string | null | undefined;
        base: Readonly<{
          owner: readonly (AgentInstructionSection & { off: boolean })[];
          plugin?: Readonly<{
            id: string;
            name: string;
            sections: readonly AgentInstructionSection[];
          }>;
          text: string;
        }>;
      }>;

  export type Agents = {
    register<Config>(type: AgentType<Config>): void;
    readonly harness: HarnessKit;
    readonly ui?: Readonly<{
      Transcript: <T extends Transcript = Transcript>(
        props: TranscriptProps<T>,
      ) => ReactElement;
      SaveButton?: ComponentType<AgentSaveButtonProps>;
      Subview?: (props: PanelSubviewProps) => ReactElement;
      useOpenTranscript?: <T>(
        conversation: AgentConversation | undefined,
        title: (row: T) => string,
        request?: OpenTranscriptRequest<T>,
        close?: () => void,
      ) => OpenTranscriptResult<T>;
    }>;
    readonly storage: AgentStore;
    snapshot(): AgentsSnapshot;
    subscribe(listener: () => void): () => void;
    subscribeSteps(agent: AgentKey, listener: () => void): () => void;
    isWorking?(): boolean;
    subscribeWorking?(listener: () => void): () => void;
    interruptedBySignIn?(agent: Agent): boolean;
    interruptedByConnection?(agent: Agent): boolean;
    readonly instructionReads?: true;
    instructionBlocks?(
      pubkey: string,
      place: Readonly<{ channelId: string; root?: string }>,
    ): Promise<AgentInstructionBlocks | undefined>;
    subscribeInstructions?(listener: () => void): () => void;
    find(pubkey: string): Agent | undefined;
    handle(agent: AgentKey): AgentHandle | undefined;
    conversationFolder?(agent: AgentKey, place: SessionPlace): string | undefined;
    assignConversationFolder?(
      agent: AgentKey,
      place: SessionPlace,
      path: string,
    ): Promise<string>;
  };

  // ---------------------------------------------------------------------------
  // Conversation Completions & Composer Tools (src/features/conversation/contracts.ts)
  // ---------------------------------------------------------------------------

  export type ComposerChannelSummary = Readonly<{
    id: string;
    channelType?: "stream" | "forum" | "dm" | "solo" | "system";
    members?: readonly string[];
    participants?: readonly string[];
  }>;

  export type ComposerSession = Readonly<{
    scope?: string;
    channels?: Readonly<{
      get?(channelId: string): ComposerChannelSummary | undefined;
    }>;
  }>;

  export type ComposerObservation = Readonly<{
    revision: number;
    text: string;
    start: number;
    end: number;
  }>;

  export type CompletionContext = Readonly<{
    session: ComposerSession;
    scope: string;
    channelId: string;
    threadRootId?: string | undefined;
  }>;

  export type CompletionQuery = Readonly<{
    start: number;
    end: number;
    query: string;
  }>;

  export type CompletionSuggestion = Readonly<{
    id: string;
    label: string;
    detail?: string;
    preview?: ReactNode;
    edit: Readonly<{ text: string }>;
  }>;

  export type CompletionResult = Readonly<{
    items: readonly CompletionSuggestion[];
    spaceId?: string | undefined;
    status?: string;
    retry?: () => void;
  }>;

  export type ComposerCompletionProps = CompletionContext &
    Readonly<{
      observation: ComposerObservation;
      query: CompletionQuery;
      publish(result: CompletionResult): (() => void) | false;
    }>;

  export type ComposerCompletion = Readonly<{
    id: string;
    title: string;
    order?: number;
    endKeys?: readonly string[];
    style?: "emoji" | "mention" | "channel";
    match(
      observation: ComposerObservation,
      context: CompletionContext,
    ): CompletionQuery | null;
    component: ComponentType<ComposerCompletionProps>;
  }>;

  export type ComposerRecipient = Readonly<{
    pubkey: string;
    name: string;
  }>;

  export type ComposerToolProps = Readonly<{
    scope: string;
    channelId: string;
    threadRootId?: string | undefined;
    disabled?: boolean;
    recipients?: readonly ComposerRecipient[];
    audience?: Readonly<{
      recipients: readonly ComposerRecipient[];
      named?: boolean;
    }>;
    focus?: () => void;
  }>;

  export type ComposerTool = Readonly<{
    id: string;
    title: string;
    order?: number;
    placement?: "send" | undefined;
    component: ComponentType<ComposerToolProps>;
  }>;

  export type ConversationKind = "solo" | "dm" | "channel";

  export type DetailsPolicyContext = Readonly<{
    conversationKind: ConversationKind;
    isLatest: boolean;
  }>;

  export type ChannelMessage = Readonly<{
    id: string;
    channelId: string;
    authorId: string;
    createdAt: number;
    content: string;
    audience?: "agents" | "details";
    [key: string]: unknown;
  }>;

  export type DetailsPolicy = Readonly<{
    id: string;
    title: string;
    opensByDefault(
      message: ChannelMessage,
      context: DetailsPolicyContext,
    ): true | undefined;
  }>;

  export type OutgoingTitlePolicy = Readonly<{
    id: string;
    requestTitle(
      context: Readonly<{
        scope: string;
        channelId: string;
        viewer: string;
        recipients: readonly string[];
      }>,
    ): boolean;
  }>;

  export type ThreadBroadcastPolicy = Readonly<{
    id: string;
    hide(
      context: Readonly<{
        channelId: string;
        threadRootId: string;
        hasOtherHuman: boolean;
      }>,
    ): boolean;
    subscribe(listener: () => void): () => void;
  }>;

  export type Conversation = Readonly<{
    readonly sendTools?: true;
    readonly minimizedMessages?: true;
    readonly messagePreviews?: true;
    readonly composerRecipientSets?: true;
    registerCompletion(provider: ComposerCompletion): void;
    registerTool?(tool: ComposerTool): void;
    registerDetailsPolicy?(policy: DetailsPolicy): void;
    registerOutgoingTitlePolicy?(policy: OutgoingTitlePolicy): void;
    registerThreadBroadcastPolicy?(policy: ThreadBroadcastPolicy): void;
  }>;

  // ---------------------------------------------------------------------------
  // Shortcuts (src/features/shortcuts/service.ts)
  // ---------------------------------------------------------------------------

  export type KeyBinding = Readonly<{
    key: string;
    /** Command on Apple platforms, Control elsewhere. */
    mod?: boolean;
    /** Control beside Command on Apple platforms. */
    ctrl?: boolean;
    shift?: boolean;
    alt?: boolean;
  }>;

  export type Shortcut = Readonly<{
    id: string;
    title: string;
    binding: KeyBinding | readonly KeyBinding[];
    run: () => void | Promise<void>;
    when?: () => boolean;
    allowInEditable?: boolean;
    allowInModal?: boolean;
    allowInVisit?: boolean;
    repeat?: boolean;
    order?: number;
  }>;

  export type Shortcuts = Readonly<{
    register(shortcut: Shortcut): void;
    pushScope?(handler: (event: unknown) => boolean | void): () => void;
    onReload?(listener: () => void | Promise<void>): () => void;
  }>;

  // ---------------------------------------------------------------------------
  // Cordis Context (augmented by Buzz host)
  // ---------------------------------------------------------------------------

  export interface Context {
    react: ReactNamespace;
    readonly pluginOwner?: Readonly<{
      id: string;
      revision: string;
    }>;
    host: Host;
    agents: Agents;
    conversation?: Conversation;
    shortcuts?: Shortcuts;
    /** Read with `ctx.reflect.get("ui")` so older hosts return `undefined`. */
    ui?: PluginUi;
    reflect: {
      get<K extends keyof Context>(name: K): Context[K] | undefined;
      get(name: string): unknown;
    };
    effect(
      callback: () => void | (() => void | Promise<void>),
      label?: string,
    ): () => void;
  }
}
