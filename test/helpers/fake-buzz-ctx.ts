import type {
  AgentConversation,
  Agent,
  AgentHandle,
  AgentStore,
  AgentType,
  ComposerCompletion,
  ComposerTool,
  Context,
  Conversation,
  Delivery,
  DetailsPolicy,
  HarnessConversation,
  HarnessKit,
  HarnessPrompt,
  HarnessScope,
  Host,
  HostMcpOptions,
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
  McpHandler,
  OpenTranscriptRequest,
  OpenTranscriptResult,
  PanelSubviewProps,
  PluginUi,
  ReactElement,
  ReactNamespace,
  RelayEvent,
  Shortcut,
  Shortcuts,
  StandaloneTurn,
  Transcript,
  TranscriptProps,
} from "@buzz/author";
import { FakeAcpPeer, type FakeAcpPeerOptions } from "./fake-acp-peer.ts";

export type FakeVNode = {
  $$type: "fake-element";
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

export function createFakeReact(): ReactNamespace {
  const createElement = (
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): FakeVNode => ({
    $$type: "fake-element",
    type,
    props: props ?? {},
    children,
  });

  const Fragment = Symbol.for("fake.react.fragment");

  return {
    createElement,
    Fragment,
    useState: <T,>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      () => {},
    ],
    useEffect: () => {},
    useMemo: <T,>(factory: () => T) => factory(),
    useCallback: <T,>(fn: T) => fn,
    useRef: <T,>(current: T) => ({ current }),
  } as unknown as ReactNamespace;
}

export function createFakePluginUi(
  react: ReactNamespace,
  options?: Readonly<{ v14?: boolean }>,
): PluginUi {
  const mk =
    (name: string) =>
    (props: Record<string, unknown>): ReactElement =>
      react.createElement(name, props) as unknown as ReactElement;

  return {
    Button: mk("PluginUi.Button"),
    Input: mk("PluginUi.Input"),
    Field: mk("PluginUi.Field"),
    Switch: mk("PluginUi.Switch"),
    Dialog: mk("PluginUi.Dialog"),
    Menu: mk("PluginUi.Menu"),
    ...(options?.v14
      ? {
          menuItemKinds: true as const,
          Badge: mk("PluginUi.Badge"),
          Select: mk("PluginUi.Select"),
          SettingsGroup: mk("PluginUi.SettingsGroup"),
          SettingsGroupExpand: mk("PluginUi.SettingsGroupExpand"),
          PreferenceRow: mk("PluginUi.PreferenceRow"),
          SwitchPreferenceRow: mk("PluginUi.SwitchPreferenceRow"),
          EmptyState: mk("PluginUi.EmptyState"),
          LoadingRegion: mk("PluginUi.LoadingRegion"),
          Accordion: mk("PluginUi.Accordion"),
          ValueChip: mk("PluginUi.ValueChip"),
          RelativeTime: mk("PluginUi.RelativeTime"),
        }
      : {}),
  };
}

export type FakeMcpServerRecord = {
  url: string;
  headers: readonly { name: string; value: string }[];
  handler: McpHandler;
  options?: HostMcpOptions;
  closed: boolean;
  server: HostMcpServer;
};

export type SpawnRecord = {
  id: string;
  options: HostProcessOptions;
  peer: FakeAcpPeer;
};

export type ReadFileRecord = {
  path: string;
  options?: Readonly<{ cwd?: string }>;
};

export type ResolveDirectoryRecord = {
  path: string;
  options?: Readonly<{ create?: boolean }>;
};

export type ReplyRecord = {
  agent: AgentHandle;
  conversation: HarnessConversation;
  text: string;
  options?: Readonly<{ notifyOwner?: boolean }>;
};

export type FakeBuzzContextOptions = {
  desktop?: boolean;
  capabilities?: {
    spawn?: boolean;
    onProcessLimit?: boolean;
    serveMcp?: boolean;
    readFile?: boolean;
    listFiles?: boolean;
    resolveDirectory?: boolean;
    probeDirectory?: boolean;
    resolveConversationFolder?: boolean;
    ui?: boolean;
    ui14?: boolean;
    transcriptUi?: boolean;
    subviewUi?: boolean;
    saveButtonUi?: boolean;
    conversation?: boolean;
    sendTools?: boolean;
    detailsPolicy?: boolean;
    shortcuts?: boolean;
  };
  onListFiles?: (
    dir: string,
    options: Readonly<{ suffix: string }>,
  ) => Promise<readonly Readonly<{ path: string; mtimeMs: number }>[]> | readonly Readonly<{ path: string; mtimeMs: number }>[];
  homeDir?: string;
  agents?: readonly Agent[];
  files?: Record<string, string | Uint8Array>;
  existingDirs?: readonly string[];
  commands?: Record<string, string | null | ((input?: string) => string | null | Promise<string | null>)>;
  onSpawn?: (
    id: string,
    options: HostProcessOptions,
  ) => FakeAcpPeer | FakeAcpPeerOptions | HostProcess;
  harnessOverrides?: Partial<HarnessKit>;
  mcpToolHandler?: McpHandler;
  initialStorage?: Record<string, string>;
  react?: ReactNamespace;
  uiOverride?: Partial<PluginUi> | (() => unknown);
};

export type FakeBuzzHarness = {
  ctx: Context;
  registeredTypes: AgentType<unknown>[];
  registeredCompletions: ComposerCompletion[];
  registeredTools: ComposerTool[];
  registeredDetailsPolicies: DetailsPolicy[];
  registeredShortcuts: Shortcut[];
  getRegisteredType<Config = unknown>(id?: string): AgentType<Config>;
  setAgents(next: readonly Agent[]): void;
  storageData: Map<string, string>;
  spawns: SpawnRecord[];
  mcpServers: FakeMcpServerRecord[];
  invokeMcp(url: string, message: unknown): Promise<unknown>;
  readFileCalls: ReadFileRecord[];
  resolveDirectoryCalls: ResolveDirectoryRecord[];
  runCommandCalls: Array<{ id: string; input?: string }>;
  systemPromptCalls: Array<{
    scope: string;
    cwd: string;
    workspace?: string;
    instructions: string;
    conversation?: HarnessConversation;
  }>;
  toolsOptionsCalls: Array<
    | Readonly<{
        read?: (path: string) => Promise<Uint8Array>;
        workspaceAccess?: true;
        contextTokens?: () => number | undefined;
      }>
    | undefined
  >;
  processLimitCallbacks: Set<() => Promise<boolean>>;
  probeDirectoryCalls: string[];
  conversationFolders: Map<string, string>;
  replies: ReplyRecord[];
  restoredPrompts: string[];
  effects: Array<{ label?: string; cleanup: (() => void | Promise<void>) | undefined; disposed: boolean }>;
  dispose(): Promise<void>;
};

export function createFakeBuzzContext(options: FakeBuzzContextOptions = {}): FakeBuzzHarness {
  const isDesktop = options.desktop ?? true;
  const caps = {
    spawn: options.capabilities?.spawn ?? isDesktop,
    onProcessLimit: options.capabilities?.onProcessLimit ?? isDesktop,
    serveMcp: options.capabilities?.serveMcp ?? isDesktop,
    readFile: options.capabilities?.readFile ?? isDesktop,
    listFiles: options.capabilities?.listFiles ?? Boolean(options.onListFiles),
    resolveDirectory: options.capabilities?.resolveDirectory ?? isDesktop,
    probeDirectory: options.capabilities?.probeDirectory ?? isDesktop,
    resolveConversationFolder:
      options.capabilities?.resolveConversationFolder ?? Boolean(options.harnessOverrides?.resolveConversationFolder),
    ui: options.capabilities?.ui ?? true,
    ui14: options.capabilities?.ui14 ?? false,
    transcriptUi: options.capabilities?.transcriptUi ?? true,
    subviewUi: options.capabilities?.subviewUi ?? false,
    saveButtonUi: options.capabilities?.saveButtonUi ?? false,
    conversation: options.capabilities?.conversation ?? true,
    sendTools: options.capabilities?.sendTools ?? true,
    detailsPolicy: options.capabilities?.detailsPolicy ?? true,
    shortcuts: options.capabilities?.shortcuts ?? true,
  };

  const homeDir = options.homeDir ?? "/Users/test";
  const storageData = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  let storageAddSeq = 1;

  const storage: AgentStore = {
    keys: () => Array.from(storageData.keys()),
    get: (key) => storageData.get(key) ?? null,
    read: async (key) => storageData.get(key) ?? null,
    scan: async (prefix) => {
      const out: Record<string, string> = {};
      for (const [k, v] of storageData.entries()) {
        if (k.startsWith(prefix)) out[k] = v;
      }
      return out;
    },
    set: async (key, value) => {
      if (value === null) {
        storageData.delete(key);
      } else {
        storageData.set(key, value);
      }
    },
    add: async (key, value) => {
      const fullKey = `${key}:${storageAddSeq++}`;
      storageData.set(fullKey, value);
      return fullKey;
    },
  };

  const spawns: SpawnRecord[] = [];
  const mcpServers: FakeMcpServerRecord[] = [];
  const readFileCalls: ReadFileRecord[] = [];
  const resolveDirectoryCalls: ResolveDirectoryRecord[] = [];
  const probeDirectoryCalls: string[] = [];
  const processLimitCallbacks = new Set<() => Promise<boolean>>();
  const runCommandCalls: Array<{ id: string; input?: string }> = [];
  const systemPromptCalls: FakeBuzzHarness["systemPromptCalls"] = [];
  const toolsOptionsCalls: FakeBuzzHarness["toolsOptionsCalls"] = [];
  const conversationFolders = new Map<string, string>();
  const replies: ReplyRecord[] = [];
  const restoredPrompts: string[] = [];
  const registeredTypes: AgentType<unknown>[] = [];
  const effects: FakeBuzzHarness["effects"] = [];

  const files = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  for (const [filePath, contents] of Object.entries(options.files ?? {})) {
    files.set(filePath, typeof contents === "string" ? encoder.encode(contents) : contents);
  }

  const existingDirs = options.existingDirs ? new Set(options.existingDirs) : undefined;

  let nextMcpPort = 41_000;

  const host: Host = {
    runCommand: async (id, input) => {
      runCommandCalls.push({ id, input });
      const entry = options.commands?.[id];
      if (typeof entry === "function") {
        return await entry(input);
      }
      return entry ?? null;
    },
    request: async () => ({ status: 200, headers: {}, body: "" }),
  };

  if (caps.spawn) {
    host.spawn = async (id, spawnOptions = {}) => {
      const custom = options.onSpawn?.(id, spawnOptions);
      if (custom && typeof custom === "object" && "exited" in custom && "write" in custom) {
        spawns.push({ id, options: spawnOptions, peer: custom as unknown as FakeAcpPeer });
        return custom as HostProcess;
      }
      const peer =
        custom instanceof FakeAcpPeer
          ? custom
          : new FakeAcpPeer({
              ...(custom as FakeAcpPeerOptions | undefined),
              spawnId: id,
              spawnOptions,
            });
      spawns.push({ id, options: spawnOptions, peer });
      return peer;
    };
  }

  if (caps.onProcessLimit) {
    host.onProcessLimit = (stopIdle) => {
      processLimitCallbacks.add(stopIdle);
      return () => {
        processLimitCallbacks.delete(stopIdle);
      };
    };
  }

  if (caps.serveMcp) {
    host.serveMcp = async (handler, mcpOptions) => {
      const port = nextMcpPort++;
      const url = `http://127.0.0.1:${port}/mcp`;
      const headers = [{ name: "Authorization", value: `Bearer fake-mcp-token-${port}` }] as const;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const record: FakeMcpServerRecord = {
        url,
        headers,
        handler,
        options: mcpOptions,
        closed: false,
        server: {
          url,
          headers,
          close: async () => {
            if (!record.closed) {
              record.closed = true;
              resolveClosed();
            }
          },
          closed: closedPromise,
        },
      };
      mcpServers.push(record);
      return record.server;
    };
  }

  if (caps.readFile) {
    host.readFile = async (filePath, readOptions) => {
      readFileCalls.push({ path: filePath, options: readOptions });
      const cwd = readOptions?.cwd;
      const fullKey = cwd && !filePath.startsWith("/") ? `${cwd.replace(/\/$/, "")}/${filePath}` : filePath;
      const found = files.get(fullKey) ?? files.get(filePath);
      if (!found) {
        throw new Error(`ENOENT: no such file: ${fullKey}`);
      }
      return found;
    };
  }

  if (caps.listFiles) {
    host.listFiles = async (dir, listOptions) => {
      if (options.onListFiles) {
        return await options.onListFiles(dir, listOptions);
      }
      const prefix = `${dir.replace(/\/$/, "")}/`;
      const out: Array<{ path: string; mtimeMs: number }> = [];
      for (const filePath of files.keys()) {
        if (filePath.startsWith(prefix) && filePath.endsWith(listOptions.suffix)) {
          out.push({ path: filePath, mtimeMs: Date.now() });
        }
      }
      return out;
    };
  }

  if (caps.resolveDirectory) {
    host.resolveDirectory = async (dirPath, resolveOptions) => {
      resolveDirectoryCalls.push({ path: dirPath, options: resolveOptions });
      const expanded =
        dirPath === "~"
          ? homeDir
          : dirPath.startsWith("~/")
            ? `${homeDir}/${dirPath.slice(2)}`
            : dirPath;
      if (existingDirs && resolveOptions?.create === false && !existingDirs.has(expanded)) {
        throw new Error(`ENOENT: no such directory: ${expanded}`);
      }
      if (existingDirs && resolveOptions?.create !== false) {
        existingDirs.add(expanded);
      }
      return expanded;
    };
  }

  if (caps.probeDirectory) {
    host.probeDirectory = async (dirPath) => {
      probeDirectoryCalls.push(dirPath);
      const expanded =
        dirPath === "~"
          ? homeDir
          : dirPath.startsWith("~/")
            ? `${homeDir}/${dirPath.slice(2)}`
            : dirPath;
      if (existingDirs && !existingDirs.has(expanded)) {
        return null;
      }
      return expanded;
    };
  }

  const react = options.react ?? createFakeReact();
  const pluginUi =
    typeof options.uiOverride === "function"
      ? undefined
      : options.uiOverride !== undefined
        ? (options.uiOverride as PluginUi)
        : caps.ui
          ? createFakePluginUi(react, { v14: caps.ui14 })
          : undefined;

  const defaultMcpHandler: McpHandler = async (message) => {
    if (options.mcpToolHandler) {
      return await options.mcpToolHandler(message);
    }
    const rpc = message as { id?: unknown; method?: string; params?: Record<string, unknown> };
    if (rpc.id === undefined || rpc.id === null) return undefined;
    if (rpc.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: rpc.id,
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
      };
    }
    if (rpc.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          tools: [
            { name: "send", description: "Send message" },
            { name: "reply_in_subthread", description: "Reply in subthread" },
            { name: "edit", description: "Edit message" },
            { name: "react", description: "React to message" },
            { name: "read", description: "Read channel" },
          ],
        },
      };
    }
    if (rpc.method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: "ok" }] },
      };
    }
    return {
      jsonrpc: "2.0",
      id: rpc.id,
      error: { code: -32601, message: `No method ${String(rpc.method)}` },
    };
  };

  let promptCursorSeq = 1;

  const defaultHarnessKit: HarnessKit = {
    conversation: async (delivery, scope: HarnessScope) => {
      if (delivery.trigger.type === "mention") {
        const event = delivery.trigger.event;
        if (event.pubkey !== delivery.agent.owner) {
          return undefined;
        }
        const channel = delivery.channelId ?? "chan-1";
        const rootTag = event.tags.find((t) => t[0] === "e" && t[3] === "root")?.[1];
        const root = scope === "thread" ? rootTag ?? event.id : undefined;
        return Object.freeze({
          key: root ? `${channel}/${root}` : channel,
          channel,
          ...(root ? { root } : {}),
          topLevel: !rootTag,
          where: root ? `thread ${root} in ${channel}` : `channel ${channel}`,
        });
      }
      if (delivery.trigger.type === "attention" || delivery.trigger.type === "plugin") {
        const channel = delivery.trigger.channel;
        const root = scope === "thread" ? delivery.trigger.root : undefined;
        return Object.freeze({
          key: root ? `${channel}/${root}` : channel,
          channel,
          ...(root ? { root } : {}),
          topLevel: Boolean(delivery.trigger.topLevel),
          where: root ? `thread ${root} in ${channel}` : `channel ${channel}`,
        });
      }
      return undefined;
    },
    systemPrompt: async (_delivery, opts) => {
      systemPromptCalls.push({
        scope: opts.scope,
        cwd: opts.cwd,
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
        instructions: opts.instructions,
        ...(opts.conversation ? { conversation: opts.conversation } : {}),
      });
      return `System prompt for ${opts.cwd} (scope=${opts.scope})${opts.instructions ? `\n${opts.instructions}` : ""}`;
    },
    turnPrompt: async (delivery, conversation, opts) => {
      const cursor = `cursor-${promptCursorSeq++}`;
      const triggerText =
        delivery.trigger.type === "mention"
          ? delivery.trigger.event.content
          : "text" in delivery.trigger && typeof delivery.trigger.text === "string"
            ? delivery.trigger.text
            : "";
      const prompt: HarnessPrompt = {
        text: opts?.cursor ? `[since ${opts.cursor}] ${triggerText}` : triggerText,
        cursor,
        restore: () => {
          restoredPrompts.push(`${conversation.key}:${cursor}`);
        },
      };
      return prompt;
    },
    standalonePrompt: (agent, text) =>
      `<context>\nScope: standalone\nAgent: ${agent.key}\n</context>\n\n${text}`,
    tools: (_agent, _conversation, toolsOpts) => {
      toolsOptionsCalls.push(toolsOpts);
      return defaultMcpHandler;
    },
    reply: async (agent, conversation, text, replyOptions) => {
      replies.push({ agent, conversation, text, options: replyOptions });
    },
    ...(caps.resolveConversationFolder
      ? {
          resolveConversationFolder: async () => undefined,
        }
      : {}),
    ...options.harnessOverrides,
  };

  let currentAgents: readonly Agent[] = options.agents ? [...options.agents] : [];
  const agentListeners = new Set<() => void>();
  const registeredCompletions: ComposerCompletion[] = [];
  const registeredTools: ComposerTool[] = [];
  const registeredDetailsPolicies: DetailsPolicy[] = [];
  const registeredShortcuts: Shortcut[] = [];

  const shortcuts: Shortcuts | undefined = caps.shortcuts
    ? {
        register(shortcut: Shortcut) {
          registeredShortcuts.push(shortcut);
        },
      }
    : undefined;

  const conversation: Conversation | undefined = caps.conversation
    ? {
        ...(caps.sendTools ? { sendTools: true as const } : {}),
        completionEntries: registeredCompletions,
        toolEntries: registeredTools,
        detailsPolicyEntries: registeredDetailsPolicies,
        registerCompletion(provider: ComposerCompletion) {
          (this as unknown as { completionEntries: ComposerCompletion[] }).completionEntries.push(
            provider,
          );
        },
        registerTool(tool: ComposerTool) {
          (this as unknown as { toolEntries: ComposerTool[] }).toolEntries.push(tool);
        },
        ...(caps.detailsPolicy
          ? {
              registerDetailsPolicy(policy: DetailsPolicy) {
                (
                  this as unknown as { detailsPolicyEntries: DetailsPolicy[] }
                ).detailsPolicyEntries.push(policy);
              },
            }
          : {}),
      } as Conversation
    : undefined;

  const useOpenTranscriptFake = <T,>(
    conversation: AgentConversation | undefined,
    _title: (row: T) => string,
    request?: OpenTranscriptRequest<T>,
    close?: () => void,
  ): OpenTranscriptResult<T> => {
    const runtimeReact = ctx.react;
    const place = conversation
      ? `${conversation.invocation ? "invocation:" : ""}${conversation.channelId}/${conversation.rootId ?? ""}`
      : "";
    const [shown, setShown] = runtimeReact.useState<
      { place: string; row: T; initial?: true } | undefined
    >(undefined);
    const [offered, setOffered] = runtimeReact.useState<{
      place: string;
      opening?: number;
    }>({ place: "" });
    const [waiting, setWaiting] = runtimeReact.useState<string | undefined>(undefined);

    const opening = request?.opening;
    const moved = offered.place !== place;
    const fresh = opening !== undefined && opening !== offered.opening;
    let currentShown = shown;
    let currentWaiting = waiting;

    if (moved || fresh) {
      setOffered({ place, ...(opening !== undefined ? { opening } : {}) });
      const asked =
        fresh && place && request?.initial !== undefined
          ? { place, row: request.initial, initial: true as const }
          : undefined;
      if (moved || asked) {
        currentShown = asked;
        setShown(asked);
      }
      currentWaiting = fresh && !asked && place && request?.searching ? place : undefined;
      setWaiting(currentWaiting);
    } else if (waiting !== undefined) {
      if (waiting !== place || !request) {
        currentWaiting = undefined;
        setWaiting(undefined);
      } else if (request.initial !== undefined) {
        currentWaiting = undefined;
        currentShown = { place, row: request.initial, initial: true };
        setWaiting(undefined);
        setShown(currentShown);
      } else if (!request.searching) {
        currentWaiting = undefined;
        setWaiting(undefined);
      }
    }

    const pending = Boolean(place && currentWaiting === place);
    runtimeReact.useEffect(() => {
      if (!request || pending) return;
      request.done();
    }, [opening, pending]);

    return {
      open: currentShown?.place === place ? currentShown.row : undefined,
      show(row: T) {
        setWaiting(undefined);
        setShown({ place, row });
      },
      back(opts?: { keepOwner?: boolean }) {
        if (close && currentShown?.initial && !opts?.keepOwner) {
          close();
        } else {
          setShown(undefined);
        }
      },
    };
  };

  const folderKeyForPlace = (agentKey: string, place: { channelId: string; root?: string }) =>
    `${agentKey}:${place.root ? `${place.channelId}/${place.root}` : place.channelId}`;

  const agents: Context["agents"] = {
    register: <Config,>(type: AgentType<Config>) => {
      registeredTypes.push(type as unknown as AgentType<unknown>);
    },
    harness: defaultHarnessKit,
    ...(caps.transcriptUi
      ? {
          ui: {
            Transcript: <T extends Transcript = Transcript>(props: TranscriptProps<T>) =>
              react.createElement("Buzz.Transcript", props as unknown as Record<string, unknown>) as unknown as ReactElement,
            ...(caps.saveButtonUi
              ? {
                  SaveButton: (props: {
                    form: string;
                    saving: boolean;
                    disabled: boolean;
                    dirty?: boolean;
                  }) =>
                    react.createElement(
                      "Buzz.SaveButton",
                      props as unknown as Record<string, unknown>,
                    ) as unknown as ReactElement,
                }
              : {}),
            ...(caps.subviewUi
              ? {
                  Subview: (props: PanelSubviewProps) =>
                    react.createElement(
                      "Buzz.Subview",
                      props as unknown as Record<string, unknown>,
                      props.children,
                    ) as unknown as ReactElement,
                  useOpenTranscript: useOpenTranscriptFake,
                }
              : {}),
          },
        }
      : {}),
    storage,
    snapshot: () => ({
      status: "ready",
      agents: currentAgents,
      running: [],
      interrupted: [],
    }),
    subscribe: (listener) => {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    },
    subscribeSteps: () => () => {},
    find: (pubkey) => currentAgents.find((a) => a.pubkey === pubkey),
    conversationFolder: (agentKey, place) =>
      conversationFolders.get(folderKeyForPlace(agentKey, place)),
    assignConversationFolder: async (agentKey, place, folderPath) => {
      conversationFolders.set(folderKeyForPlace(agentKey, place), folderPath);
      return folderPath;
    },
    handle: () => undefined,
  };

  const ctx: Context = {
    react,
    pluginOwner: { id: "com.iloveitaly.antigravity", revision: "test" },
    host,
    agents,
    ...(conversation ? { conversation } : {}),
    ...(shortcuts ? { shortcuts } : {}),
    ...(pluginUi ? { ui: pluginUi } : {}),
    reflect: {
      get(name: string) {
        if (name === "ui") {
          return typeof options.uiOverride === "function"
            ? options.uiOverride()
            : pluginUi;
        }
        if (name === "host") return host;
        if (name === "agents") return agents;
        if (name === "conversation") return conversation;
        if (name === "shortcuts") return shortcuts;
        if (name === "react") return react;
        return undefined;
      },
    } as Context["reflect"],
    effect: (callback, label) => {
      const cleanup = callback();
      const entry = {
        label,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
        disposed: false,
      };
      effects.push(entry);
      return () => {
        if (!entry.disposed) {
          entry.disposed = true;
          void entry.cleanup?.();
        }
      };
    },
  };

  return {
    ctx,
    registeredTypes,
    registeredCompletions,
    registeredTools,
    registeredDetailsPolicies,
    registeredShortcuts,
    getRegisteredType<Config = unknown>(id = "antigravity"): AgentType<Config> {
      const found = registeredTypes.find((t) => t.id === id);
      if (!found) {
        throw new Error(`No registered AgentType found with id "${id}"`);
      }
      return found as unknown as AgentType<Config>;
    },
    setAgents(next: readonly Agent[]) {
      currentAgents = [...next];
      for (const listener of Array.from(agentListeners)) {
        listener();
      }
    },
    storageData,
    spawns,
    mcpServers,
    async invokeMcp(url: string, message: unknown): Promise<unknown> {
      const rec = mcpServers.find((m) => m.url === url);
      if (!rec) throw new Error(`No fake MCP server found for URL "${url}"`);
      if (rec.closed) throw new Error(`Fake MCP server "${url}" is already closed`);
      return await rec.handler(message);
    },
    readFileCalls,
    resolveDirectoryCalls,
    probeDirectoryCalls,
    processLimitCallbacks,
    runCommandCalls,
    systemPromptCalls,
    toolsOptionsCalls,
    conversationFolders,
    replies,
    restoredPrompts,
    effects,
    async dispose(): Promise<void> {
      for (let i = effects.length - 1; i >= 0; i--) {
        const entry = effects[i];
        if (!entry.disposed) {
          entry.disposed = true;
          await entry.cleanup?.();
        }
      }
    },
  };
}

export function createFakeAgent<Config>(
  config: Config,
  overrides: Partial<Agent<Config>> = {},
): Agent<Config> {
  return {
    key: "agent-1",
    pubkey: "agent-pubkey-1",
    name: "Antigravity Test Agent",
    type: "com.iloveitaly.antigravity/antigravity",
    owner: "owner-pubkey-1",
    relay: "wss://relay.example.test",
    place: "here",
    attention: {},
    skipped: {},
    timers: {},
    attentionEnabled: false,
    config,
    ...overrides,
  };
}

export function createFakeAgentHandle(overrides: Partial<AgentHandle> = {}): AgentHandle {
  const emptyEvent: RelayEvent = {
    id: "evt-stub",
    pubkey: "agent-pubkey-1",
    created_at: Math.floor(Date.now() / 1000),
    kind: 1,
    tags: [],
    content: "",
    sig: "sig-stub",
  };
  return {
    key: "agent-1",
    pubkey: "agent-pubkey-1",
    relay: "wss://relay.example.test",
    name: "Antigravity Test Agent",
    owner: "owner-pubkey-1",
    publish: async () => emptyEvent,
    query: async () => [],
    effectiveEdit: async () => emptyEvent,
    searchProfiles: async () => [],
    upload: async () => ({}),
    media: async () => ({}),
    gitAuth: async () => ({}),
    remember: async () => emptyEvent,
    attention: {},
    ...overrides,
  };
}

export type FakeDeliveryTracker<Config> = {
  delivery: Delivery<Config>;
  abortController: AbortController;
  workingPromises: PromiseLike<unknown>[];
  steps: Array<{ tool: string; target?: string; origin?: "buzz" }>;
  actions: Array<{ eventId: string; observedAt?: number }>;
  ignoredRefusals: unknown[];
  acknowledgedCalls: Array<Readonly<{ steering?: true }> | undefined>;
  acceptedCount: number;
  supersededCount: number;
  interruptCallbacks: Array<() => Promise<void>>;
  namedTitles: string[];
  setCurrent(value: boolean): void;
};

export function createFakeDelivery<Config>(
  config: Config,
  overrides: Partial<Delivery<Config>> & {
    content?: string;
    authorPubkey?: string;
    eventId?: string;
    rootId?: string;
  } = {},
): FakeDeliveryTracker<Config> {
  const abortController = new AbortController();
  const agent = overrides.agent ?? createFakeAgentHandle();
  const eventId = overrides.eventId ?? "evt-1";
  const tags: string[][] = overrides.rootId ? [["e", overrides.rootId, "", "root"]] : [];
  const defaultTrigger: Delivery<Config>["trigger"] = {
    type: "mention",
    event: {
      id: eventId,
      pubkey: overrides.authorPubkey ?? agent.owner,
      created_at: Math.floor(Date.now() / 1000),
      kind: 1,
      tags,
      content: overrides.content ?? "Hello Antigravity",
      sig: "sig-1",
    },
  };

  let isCurrent = true;
  const tracker: FakeDeliveryTracker<Config> = {
    delivery: undefined as unknown as Delivery<Config>,
    abortController,
    workingPromises: [],
    steps: [],
    actions: [],
    ignoredRefusals: [],
    acknowledgedCalls: [],
    acceptedCount: 0,
    supersededCount: 0,
    interruptCallbacks: [],
    namedTitles: [],
    setCurrent(value: boolean) {
      isCurrent = value;
    },
  };

  tracker.delivery = {
    trigger: overrides.trigger ?? defaultTrigger,
    channelId: overrides.channelId ?? "chan-1",
    agent,
    config,
    model: overrides.model,
    effort: overrides.effort,
    ...(overrides.route ? { route: overrides.route } : {}),
    synced: overrides.synced,
    revisions: overrides.revisions,
    team: overrides.team,
    signal: overrides.signal ?? abortController.signal,
    workingUntil: (done) => {
      tracker.workingPromises.push(done);
    },
    step: (tool, target, origin) => {
      tracker.steps.push(origin ? { tool, target, origin } : { tool, target });
    },
    action: (eventId, observedAt) => {
      tracker.actions.push(
        observedAt !== undefined ? { eventId, observedAt } : { eventId },
      );
    },
    ignored: (refusal) => {
      tracker.ignoredRefusals.push(refusal);
    },
    acknowledged: (input) => {
      tracker.acknowledgedCalls.push(input);
    },
    accepted: () => {
      tracker.acceptedCount += 1;
    },
    superseded: () => {
      tracker.supersededCount += 1;
    },
    interruptible: (stop) => {
      tracker.interruptCallbacks.push(stop);
    },
    named: (title) => {
      tracker.namedTitles.push(title);
    },
    current: () => isCurrent,
  };

  return tracker;
}

export function createFakeStandaloneTurn<Config>(
  config: Config,
  promptText: string | undefined,
  overrides: Partial<StandaloneTurn<Config>> = {},
): { turn: StandaloneTurn<Config>; abortController: AbortController; tracker: FakeDeliveryTracker<Config> } {
  const abortController = new AbortController();
  const tracker = createFakeDelivery(config, { signal: abortController.signal });
  const turn: StandaloneTurn<Config> = {
    delivery: overrides.delivery ?? tracker.delivery,
    key: overrides.key ?? "standalone-1",
    signal: overrides.signal ?? abortController.signal,
    prompt: overrides.prompt ?? (async () => promptText),
  };
  return { turn, abortController, tracker };
}
