import type { Host, HostProcess, McpServer } from "@buzz/author";
import { DISPOSED_RUNTIME_ERROR, isRecord, nonEmptyString } from "./utils.ts";

/** Bounds startup and session lifecycle RPCs (`initialize`, `session/new`, `session/resume`, `session/load`, `session/set_config_option`) to tolerate slow cold starts or token refreshes without hanging indefinitely; does not apply to `session/prompt`. */
export const LIFECYCLE_RPC_TIMEOUT_MS = 60_000;
/** Best-effort grace window for local `session/close` cleanup during turn/probe teardown so shutdown never stalls. */
export const SESSION_CLOSE_TIMEOUT_MS = 5_000;
/** Grace period after sending `session/cancel` before force-rejecting an in-flight `session/prompt`, ensuring user Stop settles promptly even if `agy` is wedged. */
export const CANCEL_GRACE_TIMEOUT_MS = 5_000;
/** Idle eviction delay for `AcpBridgePool` when `activeTurns === 0`; keeps a warm `agy acp` process across back-and-forth turns while freeing RAM and Buzz's 96-process cap when unused (never interrupts active turns or loses persisted sessions). */
export const IDLE_FRONT_PROCESS_TIMEOUT_MS = 15 * 60_000;
export const STDERR_RING_BUFFER_LIMIT = 4_000;
const MAX_STDOUT_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

export const STRIPPED_BUZZ_ENV: Readonly<Record<string, null>> = {
  BUZZ_PRIVATE_KEY: null,
  BUZZ_AUTH_TAG: null,
  BUZZ_RELAY_URL: null,
};

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export type AcpConfigOptionValue = Readonly<{
  value: string;
  name?: string;
  description?: string;
}>;

export type AcpConfigOptionEntry =
  | AcpConfigOptionValue
  | Readonly<{
      group?: string;
      name?: string;
      options: readonly AcpConfigOptionEntry[];
    }>;

export type AcpConfigOption = Readonly<{
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: readonly AcpConfigOptionEntry[];
}>;

/** Recursively flattens ACP config option values, unwrapping grouped option entries. */
export function flattenConfigOptionValues(
  raw: readonly unknown[] | undefined,
): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry.options)) {
      out.push(...flattenConfigOptionValues(entry.options));
      continue;
    }
    if (typeof entry.value !== "string") continue;
    out.push({
      value: entry.value,
      ...(typeof entry.name === "string" ? { name: entry.name } : {}),
      ...(typeof entry.description === "string"
        ? { description: entry.description }
        : {}),
    });
  }
  return out;
}

export type AcpSessionResult = Readonly<{
  sessionId: string;
  models?: Readonly<{
    currentModelId?: string;
    availableModels?: readonly Readonly<{ modelId: string; name?: string }>[];
  }>;
  modes?: Readonly<{
    currentModeId?: string;
    availableModes?: readonly Readonly<{ id: string; name?: string }>[];
  }>;
  configOptions?: readonly AcpConfigOption[];
}>;

export type AcpPromptResult = Readonly<{
  stopReason?: string;
  usage?: Readonly<Record<string, unknown>>;
}>;

export type AcpInitializeResult = Readonly<{
  protocolVersion?: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: Readonly<{ name?: string; version?: string }>;
  authMethods?: readonly Readonly<{ id: string; name?: string; description?: string }>[];
}>;

export type AcpPermissionOption = Readonly<{
  optionId: string;
  name?: string;
  kind?: string;
}>;

export type AcpPermissionDecision = Readonly<{
  toolCall?: Record<string, unknown>;
  options: readonly AcpPermissionOption[];
  selectedOptionId?: string;
  outcome: "selected" | "cancelled";
}>;

export type AcpSessionUpdateListener = (update: Record<string, unknown>) => void;
export type AcpPermissionObserver = (decision: AcpPermissionDecision) => void;

type PendingRpc = {
  method: string;
  sessionId?: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

function buildSessionPayload(
  base: Record<string, unknown>,
  systemPromptAppend?: string,
): Record<string, unknown> {
  if (systemPromptAppend === undefined) return base;
  return {
    ...base,
    _meta: {
      antigravity: {
        systemPrompt: { append: systemPromptAppend },
      },
    },
  };
}

function choosePermissionOption(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once" || o.optionId === "allow_once") ??
    options.find((o) => o.kind === "allow_always" || o.optionId === "allow_always") ??
    options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"))
  );
}

export const AUTH_REQUIRED_ERROR_CODE = -32000;

export const AUTH_REQUIRED_GUIDANCE =
  "Authentication required — sign in with `agy` or `agy acp --login` in your terminal (or set `GEMINI_API_KEY`). Buzz offers to resume interrupted requests once Antigravity is signed back in.";

export function formatLimitStopError(stopReason: string | undefined): string | undefined {
  if (stopReason === "max_tokens") {
    return "Antigravity stopped after reaching its output token limit";
  }
  if (stopReason === "max_turn_requests") {
    return "Antigravity stopped after reaching its turn limit";
  }
  return undefined;
}

export function isAuthRequiredError(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === AUTH_REQUIRED_ERROR_CODE;
}

export function isMethodNotFoundError(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === -32601;
}

export function isStaleSessionError(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return false;
  // Never treat -32000 (Authentication required) as a stale session.
  if (error.code === -32000) return false;
  if (error.code === -32002) return true;
  if (error.code === -32603) {
    return /failed to read session|session not found|unknown session|expired|not found|corrupt/i.test(
      error.message,
    );
  }
  return false;
}

export function isMetaRejectionError(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return false;
  // Never treat auth (-32000), method-not-found (-32601), or session-not-found (-32002) as _meta rejection.
  if (error.code === -32000 || error.code === -32601 || error.code === -32002) {
    return false;
  }
  if (error.code === -32602) return true;
  return /_meta|systemPrompt|system\s*prompt|invalid params|unsupported/i.test(error.message);
}

const miseAvailabilityCache = new WeakMap<Host, Promise<boolean>>();

/**
 * Checks once per `Host` whether `mise` is available via `mise-version`.
 * Cached per host instance so subsequent turns do not re-run the check.
 */
export function detectMise(host: Host): Promise<boolean> {
  if (typeof host.runCommand !== "function") {
    return Promise.resolve(false);
  }
  const existing = miseAvailabilityCache.get(host);
  if (existing) return existing;
  const probe = host
    .runCommand("mise-version")
    .then((output) => typeof output === "string" && output.trim().length > 0)
    .catch(() => false);
  miseAvailabilityCache.set(host, probe);
  return probe;
}

export class AcpClient {
  private readonly proc: HostProcess;
  private readonly readOnly: boolean;
  private readonly stdoutParts: string[] = [];
  private stdoutBufferedBytes = 0;
  private readingStdout = false;
  private nestedStdout: string[] | undefined;
  private stderrBuffer = "";
  private nextId = 1;
  private alive = true;
  private supportsSystemPromptAppend = true;
  private supportsSessionResume = true;
  private supportsSessionLoad = true;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly sessionListeners = new Map<string, Set<AcpSessionUpdateListener>>();
  private readonly permissionObservers = new Map<string, Set<AcpPermissionObserver>>();
  private readonly sessionConfigOptions = new Map<string, readonly AcpConfigOption[]>();
  private readonly cancelledSessions = new Set<string>();

  private constructor(proc: HostProcess, readOnly = false) {
    this.proc = proc;
    this.readOnly = readOnly;
    void proc.exited.then((code) => {
      this.handleExit(code);
    });
  }

  static async spawn(
    host: Host,
    options: Readonly<{
      sandbox: boolean;
      includeDefaultCustomizations?: boolean;
      cwd?: string;
      additionalDirs?: readonly string[];
      useMise?: boolean;
      readOnly?: boolean;
      signal?: AbortSignal;
      makeRoom?: Readonly<{ signal: AbortSignal }>;
    }>,
  ): Promise<AcpClient> {
    if (typeof host.spawn !== "function") {
      throw new Error(
        "Antigravity requires Buzz Desktop with local process spawning support.",
      );
    }
    options.signal?.throwIfAborted();

    let clientRef: AcpClient | undefined;
    const earlyStdout: string[] = [];
    const earlyStderr: string[] = [];

    const args: string[] = [];
    if (options.sandbox) {
      args.push("--sandbox");
    }
    if (options.includeDefaultCustomizations === false) {
      args.push("--include-default-customizations=false");
    }
    if (options.additionalDirs) {
      const seenDirs = new Set<string>();
      for (const rawDir of options.additionalDirs) {
        const dir = rawDir.trim();
        if (!dir || dir === options.cwd || seenDirs.has(dir)) continue;
        seenDirs.add(dir);
        args.push("--add-dir", dir);
      }
    }

    const spawnOptions = {
      args,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.makeRoom ? { makeRoom: options.makeRoom } : {}),
      env: STRIPPED_BUZZ_ENV,
      onStdout: (chunk: string) => {
        if (clientRef) {
          clientRef.handleStdout(chunk);
        } else {
          earlyStdout.push(chunk);
        }
      },
      onStderr: (chunk: string) => {
        if (clientRef) {
          clientRef.handleStderr(chunk);
        } else {
          earlyStderr.push(chunk);
        }
      },
    };

    const spawnProc = async (): Promise<HostProcess> => {
      if (options.useMise !== false && (await detectMise(host))) {
        try {
          return await host.spawn!("agy-mise", spawnOptions);
        } catch {
          return await host.spawn!("agy", spawnOptions);
        }
      }
      return await host.spawn!("agy", spawnOptions);
    };

    const spawning = spawnProc();
    const signal = options.signal;
    const proc = signal
      ? await new Promise<HostProcess>((resolve, reject) => {
          const onAbort = () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("ACP Bridge spawn aborted"),
            );
            void spawning
              .then((lateProc) => lateProc.kill())
              .catch(() => undefined);
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          void spawning
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", onAbort));
        })
      : await spawning;

    const client = new AcpClient(proc, options.readOnly === true);
    clientRef = client;
    for (const chunk of earlyStderr) client.handleStderr(chunk);
    for (const chunk of earlyStdout) client.handleStdout(chunk);
    return client;
  }

  isAlive(): boolean {
    return this.alive;
  }

  getStderrTail(): string {
    return this.stderrBuffer;
  }

  canUseSystemPromptAppend(): boolean {
    return this.supportsSystemPromptAppend;
  }

  canUseSessionResume(): boolean {
    return this.supportsSessionResume;
  }

  canUseSessionLoad(): boolean {
    return this.supportsSessionLoad;
  }

  getSessionConfigOptions(sessionId: string): readonly AcpConfigOption[] | undefined {
    return this.sessionConfigOptions.get(sessionId);
  }

  subscribeSession(sessionId: string, listener: AcpSessionUpdateListener): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  subscribePermissions(sessionId: string, observer: AcpPermissionObserver): () => void {
    let set = this.permissionObservers.get(sessionId);
    if (!set) {
      set = new Set();
      this.permissionObservers.set(sessionId, set);
    }
    set.add(observer);
    return () => {
      const current = this.permissionObservers.get(sessionId);
      if (!current) return;
      current.delete(observer);
      if (current.size === 0) {
        this.permissionObservers.delete(sessionId);
      }
    };
  }

  async initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    signal?.throwIfAborted();
    const onAbort = () => {
      void this.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let result: AcpInitializeResult;
    try {
      result = (await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "buzz-iloveitaly-antigravity", version: "0.1.0" },
        },
        LIFECYCLE_RPC_TIMEOUT_MS,
        { killOnTimeout: true },
      )) as AcpInitializeResult;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.throwIfAborted();

    const caps = isRecord(result?.agentCapabilities) ? result.agentCapabilities : {};
    const mcpCaps = isRecord(caps.mcpCapabilities)
      ? caps.mcpCapabilities
      : isRecord(caps.mcp_capabilities)
        ? caps.mcp_capabilities
        : undefined;

    if (mcpCaps?.http !== true) {
      await this.kill();
      throw new Error(
        "Antigravity ACP server did not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http !== true). Ensure `agy acp --process-per-session` is up to date.",
      );
    }

    const meta = isRecord(caps._meta) ? caps._meta : undefined;
    const antigravityMeta = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
    const sysPromptMeta = isRecord(antigravityMeta?.systemPrompt)
      ? antigravityMeta.systemPrompt
      : undefined;
    this.supportsSystemPromptAppend = sysPromptMeta?.append !== false;

    const sessionCaps = isRecord(caps.sessionCapabilities)
      ? caps.sessionCapabilities
      : isRecord(caps.session_capabilities)
        ? caps.session_capabilities
        : undefined;
    if (sessionCaps) {
      this.supportsSessionResume =
        "resume" in sessionCaps &&
        sessionCaps.resume !== false &&
        sessionCaps.resume !== null;
      this.supportsSessionLoad =
        ("load" in sessionCaps &&
          sessionCaps.load !== false &&
          sessionCaps.load !== null) ||
        caps.loadSession === true ||
        caps.load_session === true;
    } else {
      this.supportsSessionResume = true;
      this.supportsSessionLoad =
        caps.loadSession !== false && caps.load_session !== false;
    }

    return result;
  }

  async sessionNew(params: Readonly<{
    cwd: string;
    mcpServers: readonly McpServer[];
    systemPromptAppend?: string;
  }>): Promise<AcpSessionResult> {
    const payload = buildSessionPayload(
      { cwd: params.cwd, mcpServers: params.mcpServers },
      params.systemPromptAppend,
    );
    const raw = (await this.request(
      "session/new",
      payload,
      LIFECYCLE_RPC_TIMEOUT_MS,
    )) as Partial<AcpSessionResult> | null | undefined;
    const sessionId = nonEmptyString(raw?.sessionId);
    if (!sessionId) {
      throw new Error("Antigravity ACP session/new response did not include a valid sessionId.");
    }
    this.cancelledSessions.delete(sessionId);
    const configOptions = Array.isArray(raw?.configOptions)
      ? raw.configOptions
      : this.sessionConfigOptions.get(sessionId);
    if (configOptions) {
      this.sessionConfigOptions.set(sessionId, configOptions);
    }
    return {
      ...(isRecord(raw) ? raw : {}),
      ...(configOptions ? { configOptions } : {}),
      sessionId,
    } as AcpSessionResult;
  }

  async sessionResume(params: Readonly<{
    sessionId: string;
    cwd: string;
    mcpServers: readonly McpServer[];
    systemPromptAppend?: string;
  }>): Promise<AcpSessionResult> {
    const payload = buildSessionPayload(
      { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers },
      params.systemPromptAppend,
    );
    const raw = (await this.request(
      "session/resume",
      payload,
      LIFECYCLE_RPC_TIMEOUT_MS,
      { sessionId: params.sessionId },
    )) as Partial<AcpSessionResult> | null | undefined;
    // ACP v1 allows an empty {} result on resume; preserve the requested sessionId.
    const sessionId = nonEmptyString(raw?.sessionId) ?? params.sessionId;
    this.cancelledSessions.delete(sessionId);
    const configOptions = Array.isArray(raw?.configOptions)
      ? raw.configOptions
      : this.sessionConfigOptions.get(sessionId);
    if (configOptions) {
      this.sessionConfigOptions.set(sessionId, configOptions);
    }
    return {
      ...(isRecord(raw) ? raw : {}),
      ...(configOptions ? { configOptions } : {}),
      sessionId,
    } as AcpSessionResult;
  }

  async sessionLoad(params: Readonly<{
    sessionId: string;
    cwd: string;
    mcpServers: readonly McpServer[];
    systemPromptAppend?: string;
  }>): Promise<AcpSessionResult> {
    const payload = buildSessionPayload(
      { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers },
      params.systemPromptAppend,
    );
    const raw = (await this.request(
      "session/load",
      payload,
      LIFECYCLE_RPC_TIMEOUT_MS,
      { sessionId: params.sessionId },
    )) as Partial<AcpSessionResult> | null | undefined;
    // ACP v1 allows an empty {} result on load; preserve the requested sessionId.
    const sessionId = nonEmptyString(raw?.sessionId) ?? params.sessionId;
    this.cancelledSessions.delete(sessionId);
    const configOptions = Array.isArray(raw?.configOptions)
      ? raw.configOptions
      : this.sessionConfigOptions.get(sessionId);
    if (configOptions) {
      this.sessionConfigOptions.set(sessionId, configOptions);
    }
    return {
      ...(isRecord(raw) ? raw : {}),
      ...(configOptions ? { configOptions } : {}),
      sessionId,
    } as AcpSessionResult;
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<Readonly<{ configOptions?: readonly AcpConfigOption[] }>> {
    return (await this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      LIFECYCLE_RPC_TIMEOUT_MS,
      { sessionId },
    )) as Readonly<{ configOptions?: readonly AcpConfigOption[] }>;
  }

  async sessionPrompt(
    sessionId: string,
    text: string,
  ): Promise<AcpPromptResult> {
    // session/prompt intentionally has no hard RPC timeout so long coding Turns can run freely.
    return (await this.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text }],
      },
      null,
      { sessionId },
    )) as AcpPromptResult;
  }

  async sessionCancel(sessionId: string): Promise<void> {
    this.cancelledSessions.add(sessionId);
    if (!this.alive) return;
    await this.notify("session/cancel", { sessionId });
  }

  abortSessionPrompts(sessionId: string, reason = "ACP prompt cancelled"): void {
    this.cancelledSessions.add(sessionId);
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.sessionId === sessionId && entry.method === "session/prompt") {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
  }

  async sessionClose(sessionId: string): Promise<void> {
    this.cancelledSessions.delete(sessionId);
    this.sessionConfigOptions.delete(sessionId);
    if (!this.alive) return;
    await this.request("session/close", { sessionId }, SESSION_CLOSE_TIMEOUT_MS, {
      killOnTimeout: false,
      sessionId,
    });
  }

  async kill(): Promise<void> {
    if (!this.alive) return;
    this.alive = false;
    this.stdoutParts.length = 0;
    this.stdoutBufferedBytes = 0;
    this.cancelledSessions.clear();
    this.sessionConfigOptions.clear();
    this.rejectAllPending(new Error("ACP Bridge process terminated"));
    try {
      await this.proc.kill();
    } catch {
      // Ignore kill errors on an already-exited process.
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null,
    options?: Readonly<{ killOnTimeout?: boolean; sessionId?: string }>,
  ): Promise<unknown> {
    if (!this.alive) {
      throw new Error(`ACP Bridge is closed; cannot send ${method}`);
    }

    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return await new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpc = {
        method,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        resolve,
        reject,
      };
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          const stderr = this.stderrBuffer.trim();
          const detail = stderr ? ` (stderr: ${stderr.slice(-400)})` : "";
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms${detail}`));
          // Only kill the shared front process if explicitly requested or no other requests
          // are actively running on this client (avoids terminating unrelated conversations).
          const shouldKill =
            options?.killOnTimeout === true ||
            (options?.killOnTimeout !== false && this.pending.size === 0);
          if (shouldKill) {
            void this.kill();
          }
        }, timeoutMs);
      }
      this.pending.set(id, entry);

      void this.proc.write(line).catch((err) => {
        const stored = this.pending.get(id);
        if (!stored) return;
        this.pending.delete(id);
        if (stored.timer) clearTimeout(stored.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (!this.alive) return;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    await this.proc.write(line);
  }

  private handleStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > STDERR_RING_BUFFER_LIMIT) {
      this.stderrBuffer = this.stderrBuffer.slice(-STDERR_RING_BUFFER_LIMIT);
    }
  }

  private handleStdout(chunk: string): void {
    if (!this.alive || chunk.length === 0) return;
    // A notification callback can synchronously trigger more stdout; finish the
    // current chunk first so frames stay ordered and complete.
    if (this.readingStdout) {
      this.nestedStdout ??= [];
      this.nestedStdout.push(chunk);
      return;
    }
    this.readingStdout = true;
    try {
      this.readStdoutChunk(chunk);
      if (this.nestedStdout) {
        for (let i = 0; i < this.nestedStdout.length; i++) {
          if (!this.alive) break;
          this.readStdoutChunk(this.nestedStdout[i]);
        }
      }
    } finally {
      this.readingStdout = false;
      this.nestedStdout = undefined;
    }
  }

  private readStdoutChunk(chunk: string): void {
    let start = 0;
    while (start < chunk.length && this.alive) {
      const newlineIndex = chunk.indexOf("\n", start);
      if (newlineIndex === -1) {
        const tail = chunk.slice(start);
        if (this.stdoutBufferedBytes + tail.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
          this.stdoutParts.length = 0;
          this.stdoutBufferedBytes = 0;
          void this.kill();
          return;
        }
        // Detach a short trailing slice from a large parent chunk so V8 does not pin
        // multi-megabyte history exports in memory while preserving split surrogate pairs.
        this.stdoutParts.push(
          start > tail.length ? (JSON.parse(JSON.stringify(tail)) as string) : tail,
        );
        this.stdoutBufferedBytes += tail.length;
        return;
      }

      const segmentLen = newlineIndex - start;
      if (this.stdoutBufferedBytes + segmentLen > MAX_STDOUT_LINE_BUFFER_BYTES) {
        this.stdoutParts.length = 0;
        this.stdoutBufferedBytes = 0;
        void this.kill();
        return;
      }

      let line = chunk.slice(start, newlineIndex);
      start = newlineIndex + 1;
      if (this.stdoutParts.length > 0) {
        this.stdoutParts.push(line);
        line = this.stdoutParts.join("");
        this.stdoutParts.length = 0;
        this.stdoutBufferedBytes = 0;
      }
      line = line.trim();
      if (!line) continue;
      try {
        this.handleLine(line);
      } catch {
        // A throwing callback must not discard later frames in the same chunk.
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const hasId = "id" in parsed && parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string";

    // Response to one of our client requests
    if (hasId && !hasMethod) {
      const id = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);

      if (isRecord(parsed.error)) {
        const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
        const message =
          typeof parsed.error.message === "string"
            ? parsed.error.message
            : `ACP error (${code})`;
        pending.reject(new AcpRpcError(code, message, parsed.error.data));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    // Server-initiated notification (no id)
    if (!hasId && hasMethod) {
      if (parsed.method === "session/update" && isRecord(parsed.params)) {
        const sessionId =
          typeof parsed.params.sessionId === "string" ? parsed.params.sessionId : "";
        const update = isRecord(parsed.params.update) ? parsed.params.update : undefined;
        if (sessionId && update) {
          if (
            update.sessionUpdate === "config_option_update" &&
            Array.isArray(update.configOptions)
          ) {
            this.sessionConfigOptions.set(
              sessionId,
              update.configOptions as readonly AcpConfigOption[],
            );
          }
          const listeners = this.sessionListeners.get(sessionId);
          if (listeners) {
            for (const listener of listeners) {
              try {
                listener(update);
              } catch {
                // Keep processing subsequent updates even if a listener fails.
              }
            }
          }
        }
      }
      return;
    }

    // Server-initiated JSON-RPC request (both id and method)
    if (hasId && hasMethod) {
      void this.handleServerRequest(
        parsed.id as number | string,
        parsed.method as string,
        isRecord(parsed.params) ? parsed.params : {},
      );
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === "session/request_permission") {
      const rawOptions = Array.isArray(params.options) ? params.options : [];
      const options: AcpPermissionOption[] = rawOptions
        .filter((o): o is Record<string, unknown> => isRecord(o) && typeof o.optionId === "string")
        .map((o) => ({
          optionId: o.optionId as string,
          ...(typeof o.name === "string" ? { name: o.name } : {}),
          ...(typeof o.kind === "string" ? { kind: o.kind } : {}),
        }));

      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const isCancelled =
        this.readOnly || (sessionId.length > 0 && this.cancelledSessions.has(sessionId));
      const chosen = isCancelled ? undefined : choosePermissionOption(options);
      const outcome = chosen
        ? { outcome: "selected" as const, optionId: chosen.optionId }
        : { outcome: "cancelled" as const };

      if (sessionId) {
        const observers = this.permissionObservers.get(sessionId);
        if (observers) {
          const decision: AcpPermissionDecision = {
            toolCall: isRecord(params.toolCall) ? params.toolCall : undefined,
            options,
            ...(chosen ? { selectedOptionId: chosen.optionId } : {}),
            outcome: outcome.outcome,
          };
          for (const observer of observers) {
            try {
              observer(decision);
            } catch {
              // Ignore observer errors so permission reply still completes.
            }
          }
        }
      }

      if (!this.alive) return;
      try {
        await this.proc.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } })}\n`,
        );
      } catch {
        // Ignore write error if process exited concurrently.
      }
      return;
    }

    if (!this.alive) return;
    try {
      await this.proc.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unsupported client method: ${method}` },
        })}\n`,
      );
    } catch {
      // Ignore write error if process exited concurrently.
    }
  }

  private handleExit(code: number | null): void {
    if (!this.alive && this.pending.size === 0) return;
    this.alive = false;
    const stderr = this.stderrBuffer.trim();
    const suffix = stderr ? `: ${stderr.slice(-400)}` : "";
    this.rejectAllPending(
      new Error(`ACP Bridge process exited unexpectedly (code=${String(code)})${suffix}`),
    );
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

const MAX_IDLE_WARM_PROCESSES_PER_AGENT = 4;

type ManagedFrontProcess = {
  poolKey: string;
  agentKey: string;
  sandbox: boolean;
  includeDefaultCustomizations: boolean;
  homeWorkspace?: string;
  additionalDirsKey: string;
  createdAt: number;
  lastUsedAt: number;
  ready: Promise<AcpClient>;
  client?: AcpClient;
  activeTurns: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  draining: boolean;
  disposed: boolean;
};

export type FrontProcessLease = Readonly<{
  client: AcpClient;
  release(): void;
}>;

export type AcpBridgeAcquireOptions = Readonly<{
  homeWorkspace?: string;
  additionalDirs?: readonly string[];
  makeRoom?: Readonly<{ signal: AbortSignal }>;
}>;

function normalizeAdditionalDirs(
  dirs: readonly string[] | undefined,
  cwd?: string,
): readonly string[] {
  if (!dirs || dirs.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === cwd) continue;
    unique.add(trimmed);
  }
  return Array.from(unique).sort();
}

function poolKeyFor(
  agentKey: string,
  sandbox: boolean,
  includeDefaultCustomizations: boolean,
  cwd?: string,
  homeWorkspace?: string,
  additionalDirs: readonly string[] = [],
): string {
  return JSON.stringify([
    agentKey,
    sandbox ? "sandbox" : "full",
    includeDefaultCustomizations ? "default-cust" : "workspace-only",
    cwd ?? "",
    homeWorkspace ?? "",
    additionalDirs,
  ]);
}

export class AcpBridgePool {
  private readonly host: Host;
  private readonly idleTimeoutMs: number;
  private readonly entries = new Map<string, ManagedFrontProcess>();
  private readonly drainingEntries = new Set<ManagedFrontProcess>();
  private disposed = false;

  constructor(host: Host, idleTimeoutMs = IDLE_FRONT_PROCESS_TIMEOUT_MS) {
    this.host = host;
    this.idleTimeoutMs = idleTimeoutMs;
  }

  async acquire(
    agentKey: string,
    sandbox: boolean,
    cwd?: string,
    includeDefaultCustomizations = true,
    options?: AcpBridgeAcquireOptions,
  ): Promise<FrontProcessLease> {
    if (this.disposed) {
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }

    const homeWorkspace = options?.homeWorkspace ?? cwd;
    const normalizedDirs = normalizeAdditionalDirs(options?.additionalDirs, cwd);
    const additionalDirsKey = JSON.stringify(normalizedDirs);
    const poolKey = poolKeyFor(
      agentKey,
      sandbox,
      includeDefaultCustomizations,
      cwd,
      homeWorkspace,
      normalizedDirs,
    );
    // Drain or kill any older front process for this agent when security/customization policy or home workspace changes,
    // while allowing multiple conversation worktrees/folders for the same agent to stay warm side by side.
    const superseded = Array.from(this.entries.values()).filter(
      (existing) =>
        existing.agentKey === agentKey &&
        (existing.sandbox !== sandbox ||
          existing.includeDefaultCustomizations !== includeDefaultCustomizations ||
          existing.homeWorkspace !== homeWorkspace),
    );
    if (superseded.length > 0) {
      await Promise.all(superseded.map((existing) => this.drainOrKillEntry(existing)));
    }

    if (this.disposed) {
      throw new Error(DISPOSED_RUNTIME_ERROR);
    }

    let entry: ManagedFrontProcess | undefined;
    while (true) {
      const existing = this.entries.get(poolKey);
      if (
        existing &&
        (existing.disposed || existing.draining || (existing.client && !existing.client.isAlive()))
      ) {
        await this.forceKillEntry(existing);
        if (this.disposed) {
          throw new Error(DISPOSED_RUNTIME_ERROR);
        }
        // Re-read the map after awaiting eviction so concurrent acquirers share one replacement.
        continue;
      }
      entry = existing;
      break;
    }

    if (!entry) {
      const idleForAgent = Array.from(this.entries.values())
        .filter(
          (existing) =>
            existing.agentKey === agentKey &&
            existing.poolKey !== poolKey &&
            !existing.disposed &&
            !existing.draining &&
            existing.activeTurns === 0,
        )
        .sort((a, b) => a.createdAt - b.createdAt);
      const excessCount = idleForAgent.length - (MAX_IDLE_WARM_PROCESSES_PER_AGENT - 1);
      if (excessCount > 0) {
        await Promise.all(
          idleForAgent.slice(0, excessCount).map((stale) => this.forceKillEntry(stale)),
        );
      }

      if (this.disposed) {
        throw new Error(DISPOSED_RUNTIME_ERROR);
      }

      const now = Date.now();
      const created: ManagedFrontProcess = {
        poolKey,
        agentKey,
        sandbox,
        includeDefaultCustomizations,
        homeWorkspace,
        additionalDirsKey,
        createdAt: now,
        lastUsedAt: now,
        ready: Promise.resolve(undefined as unknown as AcpClient),
        activeTurns: 0,
        draining: false,
        disposed: false,
      };

      created.ready = (async () => {
        const client = await AcpClient.spawn(this.host, {
          sandbox,
          includeDefaultCustomizations,
          cwd,
          ...(normalizedDirs.length > 0 ? { additionalDirs: normalizedDirs } : {}),
          ...(options?.makeRoom ? { makeRoom: options.makeRoom } : {}),
          useMise: true,
        });
        try {
          await client.initialize();
        } catch (err) {
          await client.kill();
          throw err;
        }
        if (created.disposed || this.disposed) {
          await client.kill();
          throw new Error("Antigravity ACP Bridge was recycled during startup.");
        }
        created.client = client;
        return client;
      })();

      // Avoid unhandled rejection if startup fails before caller awaits or on recycle
      created.ready.catch(() => {
        if (this.entries.get(poolKey) === created) {
          this.entries.delete(poolKey);
        }
        this.drainingEntries.delete(created);
      });

      this.entries.set(poolKey, created);
      entry = created;
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.lastUsedAt = Date.now();
    entry.activeTurns += 1;

    let client: AcpClient;
    try {
      client = await entry.ready;
    } catch (err) {
      entry.activeTurns = Math.max(0, entry.activeTurns - 1);
      if (this.entries.get(poolKey) === entry && !entry.client) {
        this.entries.delete(poolKey);
      }
      if (entry.draining && entry.activeTurns === 0) {
        void this.forceKillEntry(entry);
      }
      throw err;
    }

    let released = false;
    const targetEntry = entry;
    return {
      client,
      release: () => {
        if (released) return;
        released = true;
        targetEntry.lastUsedAt = Date.now();
        targetEntry.activeTurns = Math.max(0, targetEntry.activeTurns - 1);
        if (targetEntry.disposed || this.disposed) return;
        if (targetEntry.draining) {
          if (targetEntry.activeTurns === 0) {
            void this.forceKillEntry(targetEntry);
          }
          return;
        }
        if (!client.isAlive()) {
          if (this.entries.get(targetEntry.poolKey) === targetEntry) {
            this.entries.delete(targetEntry.poolKey);
          }
          return;
        }
        if (
          targetEntry.activeTurns === 0 &&
          this.entries.get(targetEntry.poolKey) === targetEntry
        ) {
          this.scheduleIdleShutdown(targetEntry);
        }
      },
    };
  }

  async stopIdlest(): Promise<boolean> {
    if (this.disposed) return false;
    let idlest: ManagedFrontProcess | undefined;
    for (const entry of this.entries.values()) {
      if (
        entry.disposed ||
        entry.draining ||
        entry.activeTurns > 0 ||
        !entry.client
      ) {
        continue;
      }
      if (!idlest || entry.lastUsedAt < idlest.lastUsedAt) {
        idlest = entry;
      }
    }
    if (!idlest) return false;
    await this.forceKillEntry(idlest);
    return true;
  }

  async recycle(agentKey: string): Promise<void> {
    const matching = Array.from(this.entries.values()).filter(
      (entry) => entry.agentKey === agentKey,
    );
    await Promise.all(matching.map((entry) => this.drainOrKillEntry(entry)));
  }

  async retire(agentKey: string): Promise<void> {
    const matching = new Set<ManagedFrontProcess>();
    for (const entry of this.entries.values()) {
      if (entry.agentKey === agentKey) matching.add(entry);
    }
    for (const entry of this.drainingEntries) {
      if (entry.agentKey === agentKey) matching.add(entry);
    }
    await Promise.all(Array.from(matching).map((entry) => this.forceKillEntry(entry)));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const all = new Set<ManagedFrontProcess>([
      ...this.entries.values(),
      ...this.drainingEntries,
    ]);
    this.entries.clear();
    this.drainingEntries.clear();
    await Promise.all(Array.from(all).map((entry) => this.forceKillEntry(entry)));
  }

  private scheduleIdleShutdown(entry: ManagedFrontProcess): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.activeTurns === 0 && !entry.disposed && !entry.draining) {
        void this.forceKillEntry(entry);
      }
    }, this.idleTimeoutMs);
  }

  private async drainOrKillEntry(entry: ManagedFrontProcess): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.entries.get(entry.poolKey) === entry) {
      this.entries.delete(entry.poolKey);
    }
    if (entry.activeTurns === 0) {
      await this.forceKillEntry(entry);
      return;
    }
    entry.draining = true;
    this.drainingEntries.add(entry);
  }

  private async forceKillEntry(entry: ManagedFrontProcess): Promise<void> {
    entry.disposed = true;
    entry.draining = false;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.entries.get(entry.poolKey) === entry) {
      this.entries.delete(entry.poolKey);
    }
    this.drainingEntries.delete(entry);
    if (entry.client) {
      await entry.client.kill();
    } else {
      try {
        const client = await entry.ready;
        await client.kill();
      } catch {
        // Ignore startup errors during disposal.
      }
    }
  }
}

function hasConfigOptionValue(
  options: readonly AcpConfigOption[] | undefined,
  configId: string,
  value: string,
): AcpConfigOption | undefined {
  const opt = options?.find((o) => o.id === configId || o.category === configId);
  if (!opt) return undefined;
  const values = flattenConfigOptionValues(opt.options);
  if (!opt.options || values.some((v) => v.value === value)) {
    return opt;
  }
  return undefined;
}

export async function applySessionConfigOptions(
  client: AcpClient,
  sessionId: string,
  session: AcpSessionResult,
  desired: Readonly<{ model: string; effort: string }>,
): Promise<void> {
  let currentOptions =
    session.configOptions ?? client.getSessionConfigOptions(sessionId);

  // Set ACP mode to "auto" when offered so tool calls auto-execute
  const modeOption = hasConfigOptionValue(currentOptions, "mode", "auto");
  const modeInLegacyModes =
    !modeOption &&
    session.modes?.availableModes?.some((m) => m.id === "auto") &&
    session.modes.currentModeId !== "auto";
  if ((modeOption && modeOption.currentValue !== "auto") || modeInLegacyModes) {
    const res = await client.setConfigOption(sessionId, modeOption?.id ?? "mode", "auto");
    if (res?.configOptions) currentOptions = res.configOptions;
  }

  // Always apply model before thought_level so thought_level validates against the chosen model
  if (desired.model) {
    const modelOpt = hasConfigOptionValue(currentOptions, "model", desired.model);
    if (modelOpt && modelOpt.currentValue !== desired.model) {
      const res = await client.setConfigOption(sessionId, modelOpt.id, desired.model);
      if (res?.configOptions) currentOptions = res.configOptions;
    }
  }

  if (desired.effort) {
    const effortOpt = hasConfigOptionValue(
      currentOptions,
      "thought_level",
      desired.effort,
    );
    if (effortOpt && effortOpt.currentValue !== desired.effort) {
      await client.setConfigOption(sessionId, effortOpt.id, desired.effort);
    }
  }
}

export async function callWithMetaFallback(
  client: AcpClient,
  systemPrompt: string,
  invoke: (systemPromptAppend?: string) => Promise<AcpSessionResult>,
): Promise<Readonly<{ sessionResult: AcpSessionResult; systemPromptAppliedViaMeta: boolean }>> {
  if (systemPrompt && client.canUseSystemPromptAppend()) {
    try {
      const sessionResult = await invoke(systemPrompt);
      return { sessionResult, systemPromptAppliedViaMeta: true };
    } catch (err) {
      if (!isMetaRejectionError(err)) {
        throw err;
      }
      const sessionResult = await invoke(undefined);
      return { sessionResult, systemPromptAppliedViaMeta: false };
    }
  }
  const sessionResult = await invoke(undefined);
  return { sessionResult, systemPromptAppliedViaMeta: false };
}

export async function tryReopenSession(
  client: AcpClient,
  params: Readonly<{
    sessionId: string;
    cwd: string;
    mcpServers: readonly McpServer[];
    systemPrompt: string;
  }>,
): Promise<
  | Readonly<{ sessionResult: AcpSessionResult; systemPromptAppliedViaMeta: boolean }>
  | undefined
> {
  let fallbackToLoad = !client.canUseSessionResume();

  if (!fallbackToLoad) {
    try {
      return await callWithMetaFallback(client, params.systemPrompt, (append) =>
        client.sessionResume({
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          ...(append !== undefined ? { systemPromptAppend: append } : {}),
        }),
      );
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        fallbackToLoad = true;
      } else if (isStaleSessionError(err)) {
        return undefined;
      } else {
        throw err;
      }
    }
  }

  if (fallbackToLoad && client.canUseSessionLoad()) {
    try {
      return await callWithMetaFallback(client, params.systemPrompt, (append) =>
        client.sessionLoad({
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          ...(append !== undefined ? { systemPromptAppend: append } : {}),
        }),
      );
    } catch (err) {
      if (isStaleSessionError(err) || isMethodNotFoundError(err)) {
        return undefined;
      }
      throw err;
    }
  }

  return undefined;
}
