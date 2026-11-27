import type { HostProcess, HostProcessOptions } from "@buzz/author";

export type JsonRpcId = number | string;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcErrorObject = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorObject };

export class FakeRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "FakeRpcError";
    this.code = code;
    this.data = data;
  }
}

export type RequestHandler = (
  params: Record<string, unknown>,
  request: JsonRpcRequest,
  peer: FakeAcpPeer,
) => unknown | Promise<unknown>;

export type NotificationHandler = (
  params: Record<string, unknown>,
  notification: JsonRpcNotification,
  peer: FakeAcpPeer,
) => void | Promise<void>;

export type FakeAcpPeerOptions = {
  spawnId?: string;
  spawnOptions?: HostProcessOptions;
  handlers?: Record<string, RequestHandler>;
  notificationHandlers?: Record<string, NotificationHandler>;
  knownSessions?: readonly string[];
  autoInitializeCapabilities?: Record<string, unknown>;
};

export function defaultConfigOptions(currentModel = "gemini-4-neon", currentEffort = "high", currentMode = "default") {
  const effortOptionsByModel: Record<string, { value: string; name: string }[]> = {
    "gemini-4-neon": [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
    "gemini-3.8-flash": [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  };

  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      ],
    },
    ...(effortOptionsByModel[currentModel]
      ? [
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: effortOptionsByModel[currentModel],
          },
        ]
      : []),
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

export function defaultAvailableModels() {
  return [
    { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
    { modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
    { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ];
}

type SessionState = {
  id: string;
  model: string;
  effort: string;
  mode: string;
};

export class FakeAcpPeer implements HostProcess {
  readonly spawnId: string;
  readonly spawnOptions: HostProcessOptions;
  readonly requests: JsonRpcRequest[] = [];
  readonly notifications: JsonRpcNotification[] = [];
  readonly responses: JsonRpcResponse[] = [];
  readonly rawWrites: string[] = [];

  killed = false;
  ended = false;
  exitCode: number | null | undefined = undefined;
  readonly exited: Promise<number | null>;

  private resolveExited!: (code: number | null) => void;
  private lineBuffer = "";
  private nextSessionNumber = 1;
  private nextServerRequestId = 10_000;
  private readonly sessions = new Map<string, SessionState>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private readonly pendingServerRequests = new Map<
    JsonRpcId,
    { resolve: (response: JsonRpcResponse) => void; reject: (error: Error) => void }
  >();
  private readonly requestWaiters: Array<{
    method: string;
    predicate?: (req: JsonRpcRequest) => boolean;
    resolve: (req: JsonRpcRequest) => void;
  }> = [];
  private readonly notificationWaiters: Array<{
    method: string;
    predicate?: (notif: JsonRpcNotification) => boolean;
    resolve: (notif: JsonRpcNotification) => void;
  }> = [];

  constructor(options: FakeAcpPeerOptions = {}) {
    this.spawnId = options.spawnId ?? "agy";
    this.spawnOptions = options.spawnOptions ?? {};
    this.exited = new Promise<number | null>((resolve) => {
      this.resolveExited = resolve;
    });

    for (const id of options.knownSessions ?? []) {
      this.sessions.set(id, { id, model: "gemini-4-neon", effort: "high", mode: "default" });
    }

    this.installDefaultHandlers(options.autoInitializeCapabilities);

    for (const [method, handler] of Object.entries(options.handlers ?? {})) {
      this.requestHandlers.set(method, handler);
    }
    for (const [method, handler] of Object.entries(options.notificationHandlers ?? {})) {
      this.notificationHandlers.set(method, handler);
    }
  }

  private installDefaultHandlers(extraCapabilities?: Record<string, unknown>): void {
    this.requestHandlers.set("initialize", () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: {
          resume: {},
          close: {},
          load: {},
          list: {},
          additionalDirectories: {},
        },
        mcpCapabilities: { http: true },
        auth: { logout: {} },
        _meta: {
          antigravity: {
            tier: true,
            systemPrompt: { append: true },
          },
        },
        ...extraCapabilities,
      },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.18" },
      authMethods: [
        { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
        { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
      ],
    }));

    this.requestHandlers.set("session/new", () => {
      const id = `fake-session-${this.nextSessionNumber++}`;
      const state: SessionState = { id, model: "gemini-4-neon", effort: "high", mode: "default" };
      this.sessions.set(id, state);
      return {
        sessionId: id,
        models: {
          currentModelId: `${state.model}-${state.effort}`,
          availableModels: defaultAvailableModels(),
        },
        modes: {
          currentModeId: state.mode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Accept edits" },
            { id: "auto", name: "Auto" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: defaultConfigOptions(state.model, state.effort, state.mode),
      };
    });

    this.requestHandlers.set("session/resume", (params) => {
      const id = String(params.sessionId ?? "");
      const state = this.sessions.get(id);
      if (!state) {
        throw new FakeRpcError(
          -32603,
          `Failed to read session ${id}; retry, or load it with session/load`,
        );
      }
      return {
        sessionId: id,
        models: {
          currentModelId: `${state.model}-${state.effort}`,
          availableModels: defaultAvailableModels(),
        },
        modes: {
          currentModeId: state.mode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Accept edits" },
            { id: "auto", name: "Auto" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: defaultConfigOptions(state.model, state.effort, state.mode),
      };
    });

    this.requestHandlers.set("session/load", (params) => {
      const id = String(params.sessionId ?? "");
      const state = this.sessions.get(id);
      if (!state) {
        throw new FakeRpcError(-32002, `Session not found: ${id}`);
      }
      return {
        sessionId: id,
        models: {
          currentModelId: `${state.model}-${state.effort}`,
          availableModels: defaultAvailableModels(),
        },
        modes: {
          currentModeId: state.mode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Accept edits" },
            { id: "auto", name: "Auto" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: defaultConfigOptions(state.model, state.effort, state.mode),
      };
    });

    this.requestHandlers.set("session/set_config_option", (params) => {
      const id = String(params.sessionId ?? "");
      const state = this.sessions.get(id) ?? {
        id,
        model: "gemini-4-neon",
        effort: "high",
        mode: "default",
      };
      const configId = String(params.configId ?? "");
      const value = String(params.value ?? "");
      if (configId === "model") state.model = value;
      if (configId === "thought_level") state.effort = value;
      if (configId === "mode") state.mode = value;
      this.sessions.set(id, state);
      return {
        configOptions: defaultConfigOptions(state.model, state.effort, state.mode),
      };
    });

    this.requestHandlers.set("session/prompt", (params) => {
      const sessionId = String(params.sessionId ?? "");
      this.emitSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OK" },
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
        },
      };
    });

    this.requestHandlers.set("session/close", () => ({}));
  }

  onRequest(method: string, handler: RequestHandler): this {
    this.requestHandlers.set(method, handler);
    return this;
  }

  onNotification(method: string, handler: NotificationHandler): this {
    this.notificationHandlers.set(method, handler);
    return this;
  }

  emitStdout(chunk: string): void {
    this.spawnOptions.onStdout?.(chunk);
  }

  emitStderr(chunk: string): void {
    this.spawnOptions.onStderr?.(chunk);
  }

  emitJson(payload: unknown): void {
    this.emitStdout(`${JSON.stringify(payload)}\n`);
  }

  emitSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.emitJson({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  }

  sendServerRequest(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = `srv-${this.nextServerRequestId++}`;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      this.pendingServerRequests.set(id, { resolve, reject });
      this.emitJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  waitForRequest(
    method: string,
    predicate?: (req: JsonRpcRequest) => boolean,
    timeoutMs = 2_000,
  ): Promise<JsonRpcRequest> {
    const existing = this.requests.find((r) => r.method === method && (!predicate || predicate(r)));
    if (existing) return Promise.resolve(existing);

    return new Promise<JsonRpcRequest>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.requestWaiters.indexOf(waiter);
        if (idx >= 0) this.requestWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for JSON-RPC request "${method}"`));
      }, timeoutMs);

      const waiter = {
        method,
        predicate,
        resolve: (req: JsonRpcRequest) => {
          clearTimeout(timer);
          resolve(req);
        },
      };
      this.requestWaiters.push(waiter);
    });
  }

  waitForNotification(
    method: string,
    predicate?: (notif: JsonRpcNotification) => boolean,
    timeoutMs = 2_000,
  ): Promise<JsonRpcNotification> {
    const existing = this.notifications.find(
      (n) => n.method === method && (!predicate || predicate(n)),
    );
    if (existing) return Promise.resolve(existing);

    return new Promise<JsonRpcNotification>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.notificationWaiters.indexOf(waiter);
        if (idx >= 0) this.notificationWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for JSON-RPC notification "${method}"`));
      }, timeoutMs);

      const waiter = {
        method,
        predicate,
        resolve: (notif: JsonRpcNotification) => {
          clearTimeout(timer);
          resolve(notif);
        },
      };
      this.notificationWaiters.push(waiter);
    });
  }

  async write(data: string): Promise<void> {
    if (this.killed || this.ended) {
      throw new Error("Cannot write to closed FakeAcpPeer");
    }
    this.rawWrites.push(data);
    this.lineBuffer += data;

    while (true) {
      const newlineIndex = this.lineBuffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = this.lineBuffer.slice(0, newlineIndex).trim();
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      this.handleIncomingLine(line);
    }
  }

  async end(data?: string): Promise<void> {
    if (data) {
      await this.write(data);
    }
    this.ended = true;
    this.exit(0);
  }

  async kill(): Promise<void> {
    this.killed = true;
    this.exit(null);
  }

  exit(code: number | null = 0): void {
    if (this.exitCode !== undefined) return;
    this.exitCode = code;
    for (const [, pending] of this.pendingServerRequests) {
      pending.reject(new Error("FakeAcpPeer exited before responding to server request"));
    }
    this.pendingServerRequests.clear();
    this.resolveExited(code);
  }

  private handleIncomingLine(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;

    if ("id" in parsed && !("method" in parsed)) {
      const response = parsed as unknown as JsonRpcResponse;
      this.responses.push(response);
      const pending = this.pendingServerRequests.get(response.id);
      if (pending) {
        this.pendingServerRequests.delete(response.id);
        pending.resolve(response);
      }
      return;
    }

    if (!("id" in parsed) && typeof parsed.method === "string") {
      const notification: JsonRpcNotification = {
        jsonrpc: "2.0",
        method: parsed.method,
        params: (parsed.params as Record<string, unknown> | undefined) ?? {},
      };
      this.notifications.push(notification);
      for (let i = this.notificationWaiters.length - 1; i >= 0; i--) {
        const w = this.notificationWaiters[i];
        if (w.method === notification.method && (!w.predicate || w.predicate(notification))) {
          this.notificationWaiters.splice(i, 1);
          w.resolve(notification);
        }
      }
      const handler = this.notificationHandlers.get(notification.method);
      if (handler) {
        void Promise.resolve(handler(notification.params ?? {}, notification, this));
      }
      return;
    }

    if (typeof parsed.method === "string") {
      const request: JsonRpcRequest = {
        jsonrpc: "2.0",
        id: parsed.id as JsonRpcId,
        method: parsed.method,
        params: (parsed.params as Record<string, unknown> | undefined) ?? {},
      };
      this.requests.push(request);
      for (let i = this.requestWaiters.length - 1; i >= 0; i--) {
        const w = this.requestWaiters[i];
        if (w.method === request.method && (!w.predicate || w.predicate(request))) {
          this.requestWaiters.splice(i, 1);
          w.resolve(request);
        }
      }
      void this.dispatchRequest(request);
    }
  }

  private async dispatchRequest(request: JsonRpcRequest): Promise<void> {
    const handler = this.requestHandlers.get(request.method);
    if (!handler) {
      this.emitJson({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` },
      });
      return;
    }
    try {
      const result = await handler(request.params ?? {}, request, this);
      if (this.exitCode === undefined) {
        this.emitJson({ jsonrpc: "2.0", id: request.id, result });
      }
    } catch (err) {
      if (this.exitCode !== undefined) return;
      if (err instanceof FakeRpcError) {
        this.emitJson({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: err.code,
            message: err.message,
            ...(err.data !== undefined ? { data: err.data } : {}),
          },
        });
        return;
      }
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        typeof (err as { code: unknown }).code === "number" &&
        "message" in err &&
        typeof (err as { message: unknown }).message === "string"
      ) {
        const rpcErr = err as JsonRpcErrorObject;
        this.emitJson({
          jsonrpc: "2.0",
          id: request.id,
          error: rpcErr,
        });
        return;
      }
      this.emitJson({
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}
