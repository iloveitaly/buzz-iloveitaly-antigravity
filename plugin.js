// src/utils.ts
var DISPOSED_RUNTIME_ERROR = "Antigravity Buzz plugin runtime has been disposed.";
var DESKTOP_HOST_UNAVAILABLE = "Antigravity requires Buzz Desktop with local process and MCP host support.";
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonEmptyString(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : void 0;
}
function isDesktopHost(ctx, options) {
	if (!(typeof ctx.host?.spawn === "function" && typeof ctx.host?.serveMcp === "function")) return false;
	return options?.requireRunCommand ? typeof ctx.host?.runCommand === "function" : true;
}
async function resolveWorkspaceDir(host, workspace, options = { create: true }) {
	if (typeof host?.resolveDirectory !== "function") return workspace;
	const create = options.create ?? true;
	if (options.fallbackOnError) try {
		return await host.resolveDirectory(workspace, { create });
	} catch {
		return workspace;
	}
	return await host.resolveDirectory(workspace, { create });
}
async function resolveConversationWorkspaces(ctx, agentKey, place, configuredWorkspace) {
	const agentWorkspace = await resolveWorkspaceDir(ctx.host, configuredWorkspace, { create: true });
	const trimmedFolder = (place && typeof ctx.agents.conversationFolder === "function" ? ctx.agents.conversationFolder(agentKey, place) : void 0)?.trim();
	if (!trimmedFolder) return {
		cwd: agentWorkspace,
		agentWorkspace,
		hasConversationFolder: false
	};
	return {
		cwd: await resolveWorkspaceDir(ctx.host, trimmedFolder, { create: false }),
		agentWorkspace,
		hasConversationFolder: true
	};
}
function slotKeyFor(agentKey, conversationKey) {
	return `${agentKey}\0${conversationKey}`;
}
function validateWorkspaceRelativePath(filePath) {
	if (typeof filePath !== "string") throw new Error("Workspace file path must be a relative path string.");
	const trimmed = filePath.trim();
	if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) throw new Error("Workspace file path is empty or contains invalid characters.");
	if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~") || /^[a-zA-Z]:/.test(trimmed)) throw new Error("Workspace file path must be relative to the agent workspace.");
	const segments = trimmed.replace(/\\/g, "/").split("/").filter((s) => s.length > 0 && s !== ".");
	if (segments.length === 0 || segments.some((s) => s === "..")) throw new Error("Workspace file path must stay within the agent workspace.");
	return segments.join("/");
}
function isDesktopUnavailableError(error) {
	const message = error instanceof Error ? error.message : String(error);
	return /desktop only|requires.*desktop|not available in browser|tauri.*unavailable|host.*unavailable/i.test(message);
}
function isTimeoutAbort(signal) {
	if (!signal.aborted) return false;
	const reason = signal.reason;
	return typeof reason === "object" && reason !== null && "name" in reason && reason.name === "TimeoutError";
}
// src/acp-bridge.ts
/** Bounds startup and session lifecycle RPCs (`initialize`, `session/new`, `session/resume`, `session/load`, `session/set_config_option`) to tolerate slow cold starts or token refreshes without hanging indefinitely; does not apply to `session/prompt`. */
var LIFECYCLE_RPC_TIMEOUT_MS = 6e4;
/** Best-effort grace window for local `session/close` cleanup during turn/probe teardown so shutdown never stalls. */
var SESSION_CLOSE_TIMEOUT_MS = 5e3;
/** Grace period after sending `session/cancel` before force-rejecting an in-flight `session/prompt`, ensuring user Stop settles promptly even if `agy` is wedged. */
var CANCEL_GRACE_TIMEOUT_MS = 5e3;
/** Idle eviction delay for `AcpBridgePool` when `activeTurns === 0`; keeps a warm `agy acp` process across back-and-forth turns while freeing RAM and Buzz's 96-process cap when unused (never interrupts active turns or loses persisted sessions). */
var IDLE_FRONT_PROCESS_TIMEOUT_MS = 9e5;
var MAX_STDOUT_LINE_BUFFER_BYTES = 4194304;
var STRIPPED_BUZZ_ENV = {
	BUZZ_PRIVATE_KEY: null,
	BUZZ_AUTH_TAG: null,
	BUZZ_RELAY_URL: null
};
var AcpRpcError = class extends Error {
	code;
	data;
	constructor(code, message, data) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
	}
};
/** Recursively flattens ACP config option values, unwrapping grouped option entries. */
function flattenConfigOptionValues(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		if (Array.isArray(entry.options)) {
			out.push(...flattenConfigOptionValues(entry.options));
			continue;
		}
		if (typeof entry.value !== "string") continue;
		out.push({
			value: entry.value,
			...typeof entry.name === "string" ? { name: entry.name } : {},
			...typeof entry.description === "string" ? { description: entry.description } : {}
		});
	}
	return out;
}
function buildSessionPayload(base, systemPromptAppend) {
	if (systemPromptAppend === void 0) return base;
	return {
		...base,
		_meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } }
	};
}
function choosePermissionOption(options) {
	return options.find((o) => o.kind === "allow_once" || o.optionId === "allow_once") ?? options.find((o) => o.kind === "allow_always" || o.optionId === "allow_always") ?? options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
}
var AUTH_REQUIRED_GUIDANCE = "Authentication required — sign in with `agy` or `agy acp --login` in your terminal (or set `GEMINI_API_KEY`). Buzz offers to resume interrupted requests once Antigravity is signed back in.";
function formatLimitStopError(stopReason) {
	if (stopReason === "max_tokens") return "Antigravity stopped after reaching its output token limit";
	if (stopReason === "max_turn_requests") return "Antigravity stopped after reaching its turn limit";
}
function isAuthRequiredError(error) {
	return error instanceof AcpRpcError && error.code === -32e3;
}
function isMethodNotFoundError(error) {
	return error instanceof AcpRpcError && error.code === -32601;
}
function isStaleSessionError(error) {
	if (!(error instanceof AcpRpcError)) return false;
	if (error.code === -32e3) return false;
	if (error.code === -32002) return true;
	if (error.code === -32603) return /failed to read session|session not found|unknown session|expired|not found|corrupt/i.test(error.message);
	return false;
}
function isMetaRejectionError(error) {
	if (!(error instanceof AcpRpcError)) return false;
	if (error.code === -32e3 || error.code === -32601 || error.code === -32002) return false;
	if (error.code === -32602) return true;
	return /_meta|systemPrompt|system\s*prompt|invalid params|unsupported/i.test(error.message);
}
var miseAvailabilityCache = /* @__PURE__ */ new WeakMap();
/**
* Checks once per `Host` whether `mise` is available via `mise-version`.
* Cached per host instance so subsequent turns do not re-run the check.
*/
function detectMise(host) {
	if (typeof host.runCommand !== "function") return Promise.resolve(false);
	const existing = miseAvailabilityCache.get(host);
	if (existing) return existing;
	const probe = host.runCommand("mise-version").then((output) => typeof output === "string" && output.trim().length > 0).catch(() => false);
	miseAvailabilityCache.set(host, probe);
	return probe;
}
var AcpClient = class AcpClient {
	proc;
	readOnly;
	stdoutParts = [];
	stdoutBufferedBytes = 0;
	readingStdout = false;
	nestedStdout;
	stderrBuffer = "";
	nextId = 1;
	alive = true;
	supportsSystemPromptAppend = true;
	supportsSessionResume = true;
	supportsSessionLoad = true;
	pending = /* @__PURE__ */ new Map();
	sessionListeners = /* @__PURE__ */ new Map();
	permissionObservers = /* @__PURE__ */ new Map();
	sessionConfigOptions = /* @__PURE__ */ new Map();
	cancelledSessions = /* @__PURE__ */ new Set();
	constructor(proc, readOnly = false) {
		this.proc = proc;
		this.readOnly = readOnly;
		proc.exited.then((code) => {
			this.handleExit(code);
		});
	}
	static async spawn(host, options) {
		if (typeof host.spawn !== "function") throw new Error("Antigravity requires Buzz Desktop with local process spawning support.");
		options.signal?.throwIfAborted();
		let clientRef;
		const earlyStdout = [];
		const earlyStderr = [];
		const args = [];
		if (options.sandbox) args.push("--sandbox");
		if (options.includeDefaultCustomizations === false) args.push("--include-default-customizations=false");
		if (options.additionalDirs) {
			const seenDirs = /* @__PURE__ */ new Set();
			for (const rawDir of options.additionalDirs) {
				const dir = rawDir.trim();
				if (!dir || dir === options.cwd || seenDirs.has(dir)) continue;
				seenDirs.add(dir);
				args.push("--add-dir", dir);
			}
		}
		const spawnOptions = {
			args,
			...options.cwd ? { cwd: options.cwd } : {},
			...options.makeRoom ? { makeRoom: options.makeRoom } : {},
			env: STRIPPED_BUZZ_ENV,
			onStdout: (chunk) => {
				if (clientRef) clientRef.handleStdout(chunk);
				else earlyStdout.push(chunk);
			},
			onStderr: (chunk) => {
				if (clientRef) clientRef.handleStderr(chunk);
				else earlyStderr.push(chunk);
			}
		};
		const spawnProc = async () => {
			if (options.useMise !== false && await detectMise(host)) try {
				return await host.spawn("agy-mise", spawnOptions);
			} catch {
				return await host.spawn("agy", spawnOptions);
			}
			return await host.spawn("agy", spawnOptions);
		};
		const spawning = spawnProc();
		const signal = options.signal;
		const proc = signal ? await new Promise((resolve, reject) => {
			const onAbort = () => {
				reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("ACP Bridge spawn aborted"));
				spawning.then((lateProc) => lateProc.kill()).catch(() => void 0);
			};
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			spawning.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		}) : await spawning;
		const client = new AcpClient(proc, options.readOnly === true);
		clientRef = client;
		for (const chunk of earlyStderr) client.handleStderr(chunk);
		for (const chunk of earlyStdout) client.handleStdout(chunk);
		return client;
	}
	isAlive() {
		return this.alive;
	}
	getStderrTail() {
		return this.stderrBuffer;
	}
	canUseSystemPromptAppend() {
		return this.supportsSystemPromptAppend;
	}
	canUseSessionResume() {
		return this.supportsSessionResume;
	}
	canUseSessionLoad() {
		return this.supportsSessionLoad;
	}
	getSessionConfigOptions(sessionId) {
		return this.sessionConfigOptions.get(sessionId);
	}
	subscribeSession(sessionId, listener) {
		let set = this.sessionListeners.get(sessionId);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			this.sessionListeners.set(sessionId, set);
		}
		set.add(listener);
		return () => {
			const current = this.sessionListeners.get(sessionId);
			if (!current) return;
			current.delete(listener);
			if (current.size === 0) this.sessionListeners.delete(sessionId);
		};
	}
	subscribePermissions(sessionId, observer) {
		let set = this.permissionObservers.get(sessionId);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			this.permissionObservers.set(sessionId, set);
		}
		set.add(observer);
		return () => {
			const current = this.permissionObservers.get(sessionId);
			if (!current) return;
			current.delete(observer);
			if (current.size === 0) this.permissionObservers.delete(sessionId);
		};
	}
	async initialize(signal) {
		signal?.throwIfAborted();
		const onAbort = () => {
			this.kill();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		let result;
		try {
			result = await this.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: {
					name: "buzz-iloveitaly-antigravity",
					version: "0.1.0"
				}
			}, LIFECYCLE_RPC_TIMEOUT_MS, { killOnTimeout: true });
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		signal?.throwIfAborted();
		const caps = isRecord(result?.agentCapabilities) ? result.agentCapabilities : {};
		if ((isRecord(caps.mcpCapabilities) ? caps.mcpCapabilities : isRecord(caps.mcp_capabilities) ? caps.mcp_capabilities : void 0)?.http !== true) {
			await this.kill();
			throw new Error("Antigravity ACP server did not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http !== true). Ensure `agy acp --process-per-session` is up to date.");
		}
		const meta = isRecord(caps._meta) ? caps._meta : void 0;
		const antigravityMeta = isRecord(meta?.antigravity) ? meta.antigravity : void 0;
		const sysPromptMeta = isRecord(antigravityMeta?.systemPrompt) ? antigravityMeta.systemPrompt : void 0;
		this.supportsSystemPromptAppend = sysPromptMeta?.append !== false;
		const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : isRecord(caps.session_capabilities) ? caps.session_capabilities : void 0;
		if (sessionCaps) {
			this.supportsSessionResume = "resume" in sessionCaps && sessionCaps.resume !== false && sessionCaps.resume !== null;
			this.supportsSessionLoad = "load" in sessionCaps && sessionCaps.load !== false && sessionCaps.load !== null || caps.loadSession === true || caps.load_session === true;
		} else {
			this.supportsSessionResume = true;
			this.supportsSessionLoad = caps.loadSession !== false && caps.load_session !== false;
		}
		return result;
	}
	async sessionNew(params) {
		const payload = buildSessionPayload({
			cwd: params.cwd,
			mcpServers: params.mcpServers
		}, params.systemPromptAppend);
		const raw = await this.request("session/new", payload, LIFECYCLE_RPC_TIMEOUT_MS);
		const sessionId = nonEmptyString(raw?.sessionId);
		if (!sessionId) throw new Error("Antigravity ACP session/new response did not include a valid sessionId.");
		this.cancelledSessions.delete(sessionId);
		const configOptions = Array.isArray(raw?.configOptions) ? raw.configOptions : this.sessionConfigOptions.get(sessionId);
		if (configOptions) this.sessionConfigOptions.set(sessionId, configOptions);
		return {
			...isRecord(raw) ? raw : {},
			...configOptions ? { configOptions } : {},
			sessionId
		};
	}
	async sessionResume(params) {
		const payload = buildSessionPayload({
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers
		}, params.systemPromptAppend);
		const raw = await this.request("session/resume", payload, LIFECYCLE_RPC_TIMEOUT_MS, { sessionId: params.sessionId });
		const sessionId = nonEmptyString(raw?.sessionId) ?? params.sessionId;
		this.cancelledSessions.delete(sessionId);
		const configOptions = Array.isArray(raw?.configOptions) ? raw.configOptions : this.sessionConfigOptions.get(sessionId);
		if (configOptions) this.sessionConfigOptions.set(sessionId, configOptions);
		return {
			...isRecord(raw) ? raw : {},
			...configOptions ? { configOptions } : {},
			sessionId
		};
	}
	async sessionLoad(params) {
		const payload = buildSessionPayload({
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers
		}, params.systemPromptAppend);
		const raw = await this.request("session/load", payload, LIFECYCLE_RPC_TIMEOUT_MS, { sessionId: params.sessionId });
		const sessionId = nonEmptyString(raw?.sessionId) ?? params.sessionId;
		this.cancelledSessions.delete(sessionId);
		const configOptions = Array.isArray(raw?.configOptions) ? raw.configOptions : this.sessionConfigOptions.get(sessionId);
		if (configOptions) this.sessionConfigOptions.set(sessionId, configOptions);
		return {
			...isRecord(raw) ? raw : {},
			...configOptions ? { configOptions } : {},
			sessionId
		};
	}
	async setConfigOption(sessionId, configId, value) {
		return await this.request("session/set_config_option", {
			sessionId,
			configId,
			value
		}, LIFECYCLE_RPC_TIMEOUT_MS, { sessionId });
	}
	async sessionPrompt(sessionId, text) {
		return await this.request("session/prompt", {
			sessionId,
			prompt: [{
				type: "text",
				text
			}]
		}, null, { sessionId });
	}
	async sessionCancel(sessionId) {
		this.cancelledSessions.add(sessionId);
		if (!this.alive) return;
		await this.notify("session/cancel", { sessionId });
	}
	abortSessionPrompts(sessionId, reason = "ACP prompt cancelled") {
		this.cancelledSessions.add(sessionId);
		for (const [id, entry] of Array.from(this.pending.entries())) if (entry.sessionId === sessionId && entry.method === "session/prompt") {
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error(reason));
		}
	}
	async sessionClose(sessionId) {
		this.cancelledSessions.delete(sessionId);
		this.sessionConfigOptions.delete(sessionId);
		if (!this.alive) return;
		await this.request("session/close", { sessionId }, SESSION_CLOSE_TIMEOUT_MS, {
			killOnTimeout: false,
			sessionId
		});
	}
	async kill() {
		if (!this.alive) return;
		this.alive = false;
		this.stdoutParts.length = 0;
		this.stdoutBufferedBytes = 0;
		this.cancelledSessions.clear();
		this.sessionConfigOptions.clear();
		this.rejectAllPending(/* @__PURE__ */ new Error("ACP Bridge process terminated"));
		try {
			await this.proc.kill();
		} catch {}
	}
	async request(method, params, timeoutMs, options) {
		if (!this.alive) throw new Error(`ACP Bridge is closed; cannot send ${method}`);
		const id = this.nextId++;
		const line = `${JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params
		})}\n`;
		return await new Promise((resolve, reject) => {
			const entry = {
				method,
				...options?.sessionId ? { sessionId: options.sessionId } : {},
				resolve,
				reject
			};
			if (timeoutMs !== null) entry.timer = setTimeout(() => {
				this.pending.delete(id);
				const stderr = this.stderrBuffer.trim();
				const detail = stderr ? ` (stderr: ${stderr.slice(-400)})` : "";
				reject(/* @__PURE__ */ new Error(`ACP request "${method}" timed out after ${timeoutMs}ms${detail}`));
				if (options?.killOnTimeout === true || options?.killOnTimeout !== false && this.pending.size === 0) this.kill();
			}, timeoutMs);
			this.pending.set(id, entry);
			this.proc.write(line).catch((err) => {
				const stored = this.pending.get(id);
				if (!stored) return;
				this.pending.delete(id);
				if (stored.timer) clearTimeout(stored.timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			});
		});
	}
	async notify(method, params) {
		if (!this.alive) return;
		const line = `${JSON.stringify({
			jsonrpc: "2.0",
			method,
			params
		})}\n`;
		await this.proc.write(line);
	}
	handleStderr(chunk) {
		this.stderrBuffer += chunk;
		if (this.stderrBuffer.length > 4e3) this.stderrBuffer = this.stderrBuffer.slice(-4e3);
	}
	handleStdout(chunk) {
		if (!this.alive || chunk.length === 0) return;
		if (this.readingStdout) {
			this.nestedStdout ??= [];
			this.nestedStdout.push(chunk);
			return;
		}
		this.readingStdout = true;
		try {
			this.readStdoutChunk(chunk);
			if (this.nestedStdout) for (let i = 0; i < this.nestedStdout.length; i++) {
				if (!this.alive) break;
				this.readStdoutChunk(this.nestedStdout[i]);
			}
		} finally {
			this.readingStdout = false;
			this.nestedStdout = void 0;
		}
	}
	readStdoutChunk(chunk) {
		let start = 0;
		while (start < chunk.length && this.alive) {
			const newlineIndex = chunk.indexOf("\n", start);
			if (newlineIndex === -1) {
				const tail = chunk.slice(start);
				if (this.stdoutBufferedBytes + tail.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
					this.stdoutParts.length = 0;
					this.stdoutBufferedBytes = 0;
					this.kill();
					return;
				}
				this.stdoutParts.push(start > tail.length ? JSON.parse(JSON.stringify(tail)) : tail);
				this.stdoutBufferedBytes += tail.length;
				return;
			}
			const segmentLen = newlineIndex - start;
			if (this.stdoutBufferedBytes + segmentLen > MAX_STDOUT_LINE_BUFFER_BYTES) {
				this.stdoutParts.length = 0;
				this.stdoutBufferedBytes = 0;
				this.kill();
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
			} catch {}
		}
	}
	handleLine(line) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(parsed)) return;
		const hasId = "id" in parsed && parsed.id !== void 0 && parsed.id !== null;
		const hasMethod = typeof parsed.method === "string";
		if (hasId && !hasMethod) {
			const id = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (isRecord(parsed.error)) {
				const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
				const message = typeof parsed.error.message === "string" ? parsed.error.message : `ACP error (${code})`;
				pending.reject(new AcpRpcError(code, message, parsed.error.data));
			} else pending.resolve(parsed.result);
			return;
		}
		if (!hasId && hasMethod) {
			if (parsed.method === "session/update" && isRecord(parsed.params)) {
				const sessionId = typeof parsed.params.sessionId === "string" ? parsed.params.sessionId : "";
				const update = isRecord(parsed.params.update) ? parsed.params.update : void 0;
				if (sessionId && update) {
					if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) this.sessionConfigOptions.set(sessionId, update.configOptions);
					const listeners = this.sessionListeners.get(sessionId);
					if (listeners) for (const listener of listeners) try {
						listener(update);
					} catch {}
				}
			}
			return;
		}
		if (hasId && hasMethod) this.handleServerRequest(parsed.id, parsed.method, isRecord(parsed.params) ? parsed.params : {});
	}
	async handleServerRequest(id, method, params) {
		if (method === "session/request_permission") {
			const options = (Array.isArray(params.options) ? params.options : []).filter((o) => isRecord(o) && typeof o.optionId === "string").map((o) => ({
				optionId: o.optionId,
				...typeof o.name === "string" ? { name: o.name } : {},
				...typeof o.kind === "string" ? { kind: o.kind } : {}
			}));
			const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
			const chosen = this.readOnly || sessionId.length > 0 && this.cancelledSessions.has(sessionId) ? void 0 : choosePermissionOption(options);
			const outcome = chosen ? {
				outcome: "selected",
				optionId: chosen.optionId
			} : { outcome: "cancelled" };
			if (sessionId) {
				const observers = this.permissionObservers.get(sessionId);
				if (observers) {
					const decision = {
						toolCall: isRecord(params.toolCall) ? params.toolCall : void 0,
						options,
						...chosen ? { selectedOptionId: chosen.optionId } : {},
						outcome: outcome.outcome
					};
					for (const observer of observers) try {
						observer(decision);
					} catch {}
				}
			}
			if (!this.alive) return;
			try {
				await this.proc.write(`${JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: { outcome }
				})}\n`);
			} catch {}
			return;
		}
		if (!this.alive) return;
		try {
			await this.proc.write(`${JSON.stringify({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32601,
					message: `Unsupported client method: ${method}`
				}
			})}\n`);
		} catch {}
	}
	handleExit(code) {
		if (!this.alive && this.pending.size === 0) return;
		this.alive = false;
		const stderr = this.stderrBuffer.trim();
		const suffix = stderr ? `: ${stderr.slice(-400)}` : "";
		this.rejectAllPending(/* @__PURE__ */ new Error(`ACP Bridge process exited unexpectedly (code=${String(code)})${suffix}`));
	}
	rejectAllPending(error) {
		for (const [, entry] of this.pending) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}
};
function normalizeAdditionalDirs(dirs, cwd) {
	if (!dirs || dirs.length === 0) return [];
	const unique = /* @__PURE__ */ new Set();
	for (const raw of dirs) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed === cwd) continue;
		unique.add(trimmed);
	}
	return Array.from(unique).sort();
}
function poolKeyFor(agentKey, sandbox, includeDefaultCustomizations, cwd, homeWorkspace, additionalDirs = []) {
	return JSON.stringify([
		agentKey,
		sandbox ? "sandbox" : "full",
		includeDefaultCustomizations ? "default-cust" : "workspace-only",
		cwd ?? "",
		homeWorkspace ?? "",
		additionalDirs
	]);
}
var AcpBridgePool = class {
	host;
	idleTimeoutMs;
	entries = /* @__PURE__ */ new Map();
	drainingEntries = /* @__PURE__ */ new Set();
	disposed = false;
	constructor(host, idleTimeoutMs = IDLE_FRONT_PROCESS_TIMEOUT_MS) {
		this.host = host;
		this.idleTimeoutMs = idleTimeoutMs;
	}
	async acquire(agentKey, sandbox, cwd, includeDefaultCustomizations = true, options) {
		if (this.disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
		const homeWorkspace = options?.homeWorkspace ?? cwd;
		const normalizedDirs = normalizeAdditionalDirs(options?.additionalDirs, cwd);
		const additionalDirsKey = JSON.stringify(normalizedDirs);
		const poolKey = poolKeyFor(agentKey, sandbox, includeDefaultCustomizations, cwd, homeWorkspace, normalizedDirs);
		const superseded = Array.from(this.entries.values()).filter((existing) => existing.agentKey === agentKey && (existing.sandbox !== sandbox || existing.includeDefaultCustomizations !== includeDefaultCustomizations || existing.homeWorkspace !== homeWorkspace));
		if (superseded.length > 0) await Promise.all(superseded.map((existing) => this.drainOrKillEntry(existing)));
		if (this.disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
		let entry;
		while (true) {
			const existing = this.entries.get(poolKey);
			if (existing && (existing.disposed || existing.draining || existing.client && !existing.client.isAlive())) {
				await this.forceKillEntry(existing);
				if (this.disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
				continue;
			}
			entry = existing;
			break;
		}
		if (!entry) {
			const idleForAgent = Array.from(this.entries.values()).filter((existing) => existing.agentKey === agentKey && existing.poolKey !== poolKey && !existing.disposed && !existing.draining && existing.activeTurns === 0).sort((a, b) => a.createdAt - b.createdAt);
			const excessCount = idleForAgent.length - 3;
			if (excessCount > 0) await Promise.all(idleForAgent.slice(0, excessCount).map((stale) => this.forceKillEntry(stale)));
			if (this.disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
			const now = Date.now();
			const created = {
				poolKey,
				agentKey,
				sandbox,
				includeDefaultCustomizations,
				homeWorkspace,
				additionalDirsKey,
				createdAt: now,
				lastUsedAt: now,
				ready: Promise.resolve(void 0),
				activeTurns: 0,
				draining: false,
				disposed: false
			};
			created.ready = (async () => {
				const client = await AcpClient.spawn(this.host, {
					sandbox,
					includeDefaultCustomizations,
					cwd,
					...normalizedDirs.length > 0 ? { additionalDirs: normalizedDirs } : {},
					...options?.makeRoom ? { makeRoom: options.makeRoom } : {},
					useMise: true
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
			created.ready.catch(() => {
				if (this.entries.get(poolKey) === created) this.entries.delete(poolKey);
				this.drainingEntries.delete(created);
			});
			this.entries.set(poolKey, created);
			entry = created;
		}
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = void 0;
		}
		entry.lastUsedAt = Date.now();
		entry.activeTurns += 1;
		let client;
		try {
			client = await entry.ready;
		} catch (err) {
			entry.activeTurns = Math.max(0, entry.activeTurns - 1);
			if (this.entries.get(poolKey) === entry && !entry.client) this.entries.delete(poolKey);
			if (entry.draining && entry.activeTurns === 0) this.forceKillEntry(entry);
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
					if (targetEntry.activeTurns === 0) this.forceKillEntry(targetEntry);
					return;
				}
				if (!client.isAlive()) {
					if (this.entries.get(targetEntry.poolKey) === targetEntry) this.entries.delete(targetEntry.poolKey);
					return;
				}
				if (targetEntry.activeTurns === 0 && this.entries.get(targetEntry.poolKey) === targetEntry) this.scheduleIdleShutdown(targetEntry);
			}
		};
	}
	async stopIdlest() {
		if (this.disposed) return false;
		let idlest;
		for (const entry of this.entries.values()) {
			if (entry.disposed || entry.draining || entry.activeTurns > 0 || !entry.client) continue;
			if (!idlest || entry.lastUsedAt < idlest.lastUsedAt) idlest = entry;
		}
		if (!idlest) return false;
		await this.forceKillEntry(idlest);
		return true;
	}
	async recycle(agentKey) {
		const matching = Array.from(this.entries.values()).filter((entry) => entry.agentKey === agentKey);
		await Promise.all(matching.map((entry) => this.drainOrKillEntry(entry)));
	}
	async retire(agentKey) {
		const matching = /* @__PURE__ */ new Set();
		for (const entry of this.entries.values()) if (entry.agentKey === agentKey) matching.add(entry);
		for (const entry of this.drainingEntries) if (entry.agentKey === agentKey) matching.add(entry);
		await Promise.all(Array.from(matching).map((entry) => this.forceKillEntry(entry)));
	}
	async dispose() {
		this.disposed = true;
		const all = /* @__PURE__ */ new Set([...this.entries.values(), ...this.drainingEntries]);
		this.entries.clear();
		this.drainingEntries.clear();
		await Promise.all(Array.from(all).map((entry) => this.forceKillEntry(entry)));
	}
	scheduleIdleShutdown(entry) {
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = void 0;
			if (entry.activeTurns === 0 && !entry.disposed && !entry.draining) this.forceKillEntry(entry);
		}, this.idleTimeoutMs);
	}
	async drainOrKillEntry(entry) {
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = void 0;
		}
		if (this.entries.get(entry.poolKey) === entry) this.entries.delete(entry.poolKey);
		if (entry.activeTurns === 0) {
			await this.forceKillEntry(entry);
			return;
		}
		entry.draining = true;
		this.drainingEntries.add(entry);
	}
	async forceKillEntry(entry) {
		entry.disposed = true;
		entry.draining = false;
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = void 0;
		}
		if (this.entries.get(entry.poolKey) === entry) this.entries.delete(entry.poolKey);
		this.drainingEntries.delete(entry);
		if (entry.client) await entry.client.kill();
		else try {
			await (await entry.ready).kill();
		} catch {}
	}
};
function hasConfigOptionValue(options, configId, value) {
	const opt = options?.find((o) => o.id === configId || o.category === configId);
	if (!opt) return void 0;
	const values = flattenConfigOptionValues(opt.options);
	if (!opt.options || values.some((v) => v.value === value)) return opt;
}
async function applySessionConfigOptions(client, sessionId, session, desired) {
	let currentOptions = session.configOptions ?? client.getSessionConfigOptions(sessionId);
	const modeOption = hasConfigOptionValue(currentOptions, "mode", "auto");
	const modeInLegacyModes = !modeOption && session.modes?.availableModes?.some((m) => m.id === "auto") && session.modes.currentModeId !== "auto";
	if (modeOption && modeOption.currentValue !== "auto" || modeInLegacyModes) {
		const res = await client.setConfigOption(sessionId, modeOption?.id ?? "mode", "auto");
		if (res?.configOptions) currentOptions = res.configOptions;
	}
	if (desired.model) {
		const modelOpt = hasConfigOptionValue(currentOptions, "model", desired.model);
		if (modelOpt && modelOpt.currentValue !== desired.model) {
			const res = await client.setConfigOption(sessionId, modelOpt.id, desired.model);
			if (res?.configOptions) currentOptions = res.configOptions;
		}
	}
	if (desired.effort) {
		const effortOpt = hasConfigOptionValue(currentOptions, "thought_level", desired.effort);
		if (effortOpt && effortOpt.currentValue !== desired.effort) await client.setConfigOption(sessionId, effortOpt.id, desired.effort);
	}
}
async function callWithMetaFallback(client, systemPrompt, invoke) {
	if (systemPrompt && client.canUseSystemPromptAppend()) try {
		return {
			sessionResult: await invoke(systemPrompt),
			systemPromptAppliedViaMeta: true
		};
	} catch (err) {
		if (!isMetaRejectionError(err)) throw err;
		return {
			sessionResult: await invoke(void 0),
			systemPromptAppliedViaMeta: false
		};
	}
	return {
		sessionResult: await invoke(void 0),
		systemPromptAppliedViaMeta: false
	};
}
async function tryReopenSession(client, params) {
	let fallbackToLoad = !client.canUseSessionResume();
	if (!fallbackToLoad) try {
		return await callWithMetaFallback(client, params.systemPrompt, (append) => client.sessionResume({
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers,
			...append !== void 0 ? { systemPromptAppend: append } : {}
		}));
	} catch (err) {
		if (isMethodNotFoundError(err)) fallbackToLoad = true;
		else if (isStaleSessionError(err)) return;
		else throw err;
	}
	if (fallbackToLoad && client.canUseSessionLoad()) try {
		return await callWithMetaFallback(client, params.systemPrompt, (append) => client.sessionLoad({
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers,
			...append !== void 0 ? { systemPromptAppend: append } : {}
		}));
	} catch (err) {
		if (isStaleSessionError(err) || isMethodNotFoundError(err)) return;
		throw err;
	}
}
// src/config.ts
var DEFAULT_CONFIG = {
	model: "",
	effort: "",
	instructions: "",
	workspace: "~/.buzz",
	scope: "thread",
	sandbox: false,
	minimalPrompt: false,
	includeDefaultCustomizations: true
};
var SKILL_FOLDERS = ["~/.gemini/config/skills", "~/.agents/skills"];
var PROTECTION_UNAVAILABLE = "Antigravity runs as an external harness and cannot enforce Buzz's native protected-agent containment. Use Antigravity's built-in OS sandbox setting for unprotected agents instead.";
var MIGRATION_WARNING = "Switching to Antigravity starts fresh Antigravity sessions; prior harness conversation history is not transferred, and model/thinking selections reset to Antigravity defaults.";
/**
* Buzz's maximum allowed `timeoutMs` (`TIMEOUT_LIMIT_MS` = 30m); bounds only
* pre-handover steps (such as waiting for compaction) before `workingUntil(done)`.
* Once handed over, active and queued turns ignore `TimeoutError` and have no execution timeout.
*/
var HANDOVER_TIMEOUT_MS = 18e5;
var SYNCED_SETTINGS_SCHEMA = {
	model: "string",
	effort: "string",
	scope: ["thread", "channel"]
};
var SETTINGS_PROPOSAL_SUPPORT = Object.freeze({});
function readAntigravityModelSettings(rawConfig, providerDefaults, context) {
	const saved = normalizeConfig(rawConfig);
	const execution = context?.execution ?? "local";
	const unavailable = execution === "unavailable" ? "execution-unavailable" : execution === "remote" ? "remote" : void 0;
	const configuredModel = saved.model.trim();
	const routeSelected = isRouteModel(configuredModel);
	const configuredEffort = routeSelected ? "" : saved.effort.trim();
	const deviceModel = launchModelForConfig(providerDefaults?.model ?? "");
	const deviceEffort = !routeSelected && (!configuredModel || configuredModel === deviceModel) ? providerDefaults?.effort.trim() ?? "" : "";
	const resolvedModel = unavailable ? { unavailable } : configuredModel ? {
		value: configuredModel,
		source: "configured"
	} : deviceModel ? {
		value: deviceModel,
		source: "device"
	} : { unavailable: "unknown" };
	const resolvedEffort = unavailable ? { unavailable } : configuredEffort ? {
		value: configuredEffort,
		source: "configured"
	} : deviceEffort ? {
		value: deviceEffort,
		source: "device"
	} : { unavailable: "unknown" };
	return {
		model: configuredModel ? {
			source: "configured",
			value: configuredModel,
			resolved: resolvedModel
		} : {
			source: "default",
			resolved: resolvedModel
		},
		effort: configuredEffort ? {
			source: "configured",
			value: configuredEffort,
			resolved: resolvedEffort
		} : {
			source: "default",
			resolved: resolvedEffort
		}
	};
}
function routeOfModel(model) {
	const value = model?.trim();
	return value?.startsWith("route:") ? value.slice(6) || void 0 : void 0;
}
function isRouteModel(model) {
	return routeOfModel(model) !== void 0;
}
function launchModelForConfig(model) {
	const trimmed = model.trim();
	return isRouteModel(trimmed) ? "" : trimmed;
}
function resolveTurnModelAndEffort(params) {
	const deliveryModel = params.deliveryModel.trim();
	const deliveryEffort = params.deliveryEffort.trim();
	const routedModel = !deliveryModel ? launchModelForConfig(params.routedModel ?? "") : "";
	const routedEffort = !deliveryEffort && (!deliveryModel || routedModel === deliveryModel) ? params.routedEffort?.trim() || "" : "";
	const inheritedStickyModel = launchModelForConfig(params.inheritedStickyModel);
	const inheritedStickyEffort = inheritedStickyModel ? params.inheritedStickyEffort.trim() : "";
	const configModel = launchModelForConfig(params.configModel);
	const configEffort = configModel ? params.configEffort.trim() : "";
	const providerDefaultModel = launchModelForConfig(params.providerDefaults?.model ?? "");
	const stickyModel = deliveryModel || inheritedStickyModel;
	const stickyEffort = deliveryEffort || (!deliveryModel || deliveryModel === inheritedStickyModel ? inheritedStickyEffort : "");
	const turnPickModel = deliveryModel || routedModel;
	const explicitModel = turnPickModel || stickyModel || configModel;
	return {
		stickyModel,
		stickyEffort,
		desiredModel: explicitModel || providerDefaultModel,
		desiredEffort: deliveryEffort || (!turnPickModel || !routedModel || turnPickModel === routedModel ? routedEffort : "") || (!turnPickModel || !stickyModel || turnPickModel === stickyModel ? stickyEffort : "") || (!turnPickModel && !stickyModel || !configModel || (turnPickModel || stickyModel) === configModel ? configEffort : "") || (!explicitModel || explicitModel === providerDefaultModel ? params.providerDefaults?.effort.trim() || "" : "")
	};
}
function isValidWorkspace(value) {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
	return /^(?:\/|~(?:\/|$))/.test(trimmed);
}
function normalizeConfig(config) {
	return {
		model: typeof config?.model === "string" ? config.model : DEFAULT_CONFIG.model,
		effort: typeof config?.effort === "string" ? config.effort : DEFAULT_CONFIG.effort,
		instructions: typeof config?.instructions === "string" ? config.instructions : DEFAULT_CONFIG.instructions,
		workspace: isValidWorkspace(config?.workspace) ? config.workspace.trim() : DEFAULT_CONFIG.workspace,
		scope: config?.scope === "channel" ? "channel" : "thread",
		sandbox: typeof config?.sandbox === "boolean" ? config.sandbox : DEFAULT_CONFIG.sandbox,
		minimalPrompt: typeof config?.minimalPrompt === "boolean" ? config.minimalPrompt : DEFAULT_CONFIG.minimalPrompt,
		includeDefaultCustomizations: typeof config?.includeDefaultCustomizations === "boolean" ? config.includeDefaultCustomizations : DEFAULT_CONFIG.includeDefaultCustomizations
	};
}
function carryConfig(config) {
	const normalized = normalizeConfig(config);
	const out = { sessionScope: normalized.scope };
	if (normalized.instructions.trim().length > 0) out.instructions = normalized.instructions;
	if (isValidWorkspace(config?.workspace)) out.workspace = config.workspace.trim();
	return out;
}
function adoptCarry(carry, config) {
	const base = normalizeConfig(config);
	const instructions = typeof carry.instructions === "string" && carry.instructions.trim().length > 0 ? carry.instructions : base.instructions;
	const workspace = isValidWorkspace(carry.workspace) ? carry.workspace.trim() : base.workspace;
	const scope = carry.sessionScope === "channel" ? "channel" : carry.sessionScope === "thread" ? "thread" : base.scope;
	return {
		...base,
		instructions,
		workspace,
		scope
	};
}
function applySyncedSettings(config, settings) {
	const base = normalizeConfig(config);
	const scope = settings.scope === "channel" ? "channel" : settings.scope === "thread" ? "thread" : DEFAULT_CONFIG.scope;
	return {
		...base,
		model: typeof settings.model === "string" ? settings.model : DEFAULT_CONFIG.model,
		effort: typeof settings.effort === "string" ? settings.effort : DEFAULT_CONFIG.effort,
		scope
	};
}
function describeMigration(config) {
	const normalized = normalizeConfig(config);
	return [
		{
			id: "workspace",
			label: `Workspace: ${normalized.workspace}`,
			isOverride: normalized.workspace !== DEFAULT_CONFIG.workspace
		},
		{
			id: "scope",
			label: `Session scope: ${normalized.scope}`,
			isOverride: normalized.scope !== DEFAULT_CONFIG.scope
		},
		{
			id: "sandbox",
			label: normalized.sandbox ? "Execution: Sandboxed (--sandbox)" : "Execution: Full access (unsandboxed)",
			isOverride: normalized.sandbox !== DEFAULT_CONFIG.sandbox
		},
		{
			id: "minimalPrompt",
			label: normalized.minimalPrompt ? "Prompt: Minimal Buzz prompt" : "Prompt: Standard Buzz prompt",
			isOverride: normalized.minimalPrompt !== DEFAULT_CONFIG.minimalPrompt
		},
		{
			id: "includeDefaultCustomizations",
			label: normalized.includeDefaultCustomizations ? "Customizations: Include global/default" : "Customizations: Workspace-only",
			isOverride: normalized.includeDefaultCustomizations !== DEFAULT_CONFIG.includeDefaultCustomizations
		}
	];
}
function formatAgentSummary(config) {
	const normalized = normalizeConfig(config);
	const parts = [normalized.workspace];
	if (normalized.minimalPrompt) parts.push("minimal prompt");
	if (!normalized.includeDefaultCustomizations) parts.push("workspace-only customizations");
	if (normalized.sandbox) parts.push("sandbox");
	return parts.join(" · ");
}
var PROVIDER_DEFAULTS_STORAGE_KEY = "com.iloveitaly.antigravity.provider-defaults.v1";
var DEFAULT_PROVIDER_DEFAULTS = Object.freeze({
	model: "gemini-helium",
	effort: "high"
});
function readStoredProviderDefaults(raw) {
	if (!raw) return DEFAULT_PROVIDER_DEFAULTS;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return DEFAULT_PROVIDER_DEFAULTS;
		const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
		const effort = typeof parsed.effort === "string" ? parsed.effort.trim() : "";
		if (!model && !effort) return DEFAULT_PROVIDER_DEFAULTS;
		return Object.freeze({
			model,
			effort
		});
	} catch {
		return DEFAULT_PROVIDER_DEFAULTS;
	}
}
var INSTALL_GUIDANCE = "Could not run `agy --version`. Install the Google Antigravity CLI (`agy`) so it is available on PATH, then sign in with `agy` or `agy acp --login` (or set `GEMINI_API_KEY` in your environment).";
var AUTH_GUIDANCE = "Antigravity CLI is installed but not signed in. Run `agy` or `agy acp --login` in your terminal to sign in, or start Buzz with `GEMINI_API_KEY` set in your environment. Buzz never stores raw API keys.";
var DESKTOP_ONLY_GUIDANCE = "Antigravity runs locally via the `agy` CLI and requires Buzz Desktop with local process and MCP host support.";
var EFFORT_ORDER = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
var DEFAULT_EFFORT_LABELS = {
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra",
	max: "Max"
};
var EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
function stripEffortSuffixFromLabel(label) {
	return label.replace(/\s*\((?:minimal|low|medium|high|xhigh|extra|max)\)\s*$/i, "").trim();
}
function groupModelVariants(rows) {
	const effortSetsByBase = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const match = EFFORT_SUFFIX_RE.exec(row.id);
		if (!match) continue;
		const baseId = match[1];
		const effortId = match[2].toLowerCase();
		let set = effortSetsByBase.get(baseId);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			effortSetsByBase.set(baseId, set);
		}
		set.add(effortId);
	}
	const orderedIds = [];
	const groups = /* @__PURE__ */ new Map();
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
					seenEfforts: /* @__PURE__ */ new Set()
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
				seenEfforts: /* @__PURE__ */ new Set()
			});
			orderedIds.push(row.id);
		}
	}
	const models = orderedIds.map((id) => {
		const acc = groups.get(id);
		if (acc.effortIds.length === 0) return {
			id: acc.id,
			label: acc.label,
			efforts: []
		};
		const defaultEffort = acc.effortIds[0];
		const sortedEfforts = acc.effortIds.slice().sort((a, b) => effortSortRank(a) - effortSortRank(b)).map((effortId) => ({
			id: effortId,
			label: formatEffortLabel(effortId)
		}));
		return {
			id: acc.id,
			label: acc.label,
			efforts: sortedEfforts,
			effort: defaultEffort
		};
	});
	return {
		defaultCurrent: models[0]?.id ?? "",
		models
	};
}
function parseAgyModelsTsv(stdout) {
	const rows = [];
	for (const rawLine of stdout.split(/\r?\n/)) {
		const tabIdx = rawLine.indexOf("	");
		if (tabIdx === -1) continue;
		const id = rawLine.slice(0, tabIdx).trim();
		if (!id) continue;
		const label = rawLine.slice(tabIdx + 1).trim();
		rows.push({
			id,
			label: label || id
		});
	}
	return groupModelVariants(rows);
}
function isAuthenticationError(error) {
	if (error instanceof AcpRpcError && error.code === -32e3) return true;
	const message = error instanceof Error ? error.message : String(error);
	return /authentication required|not authenticated|unauthenticated|sign in|login required/i.test(message);
}
function formatEffortLabel(effortId, labelOverrides) {
	const override = labelOverrides?.get(effortId) ?? labelOverrides?.get(effortId.toLowerCase());
	if (override) return override;
	const known = DEFAULT_EFFORT_LABELS[effortId.toLowerCase()];
	if (known) return known;
	return effortId.length > 0 ? effortId[0].toUpperCase() + effortId.slice(1) : effortId;
}
function effortSortRank(effortId, orderOverrides) {
	const lower = effortId.toLowerCase();
	const baseRank = EFFORT_ORDER.indexOf(lower);
	if (baseRank >= 0) return baseRank;
	const customRank = orderOverrides?.get(effortId) ?? orderOverrides?.get(lower);
	if (customRank !== void 0) return EFFORT_ORDER.length + customRank;
	return EFFORT_ORDER.length + 1e3;
}
function findConfigOption(options, idOrCategory) {
	return options?.find((opt) => opt.id === idOrCategory || opt.category === idOrCategory);
}
function parseSessionModels(session) {
	const modelOption = findConfigOption(session.configOptions, "model");
	const thoughtOption = findConfigOption(session.configOptions, "thought_level");
	const effortLabelOverrides = /* @__PURE__ */ new Map();
	const effortOrderOverrides = /* @__PURE__ */ new Map();
	const knownEffortIds = new Set(EFFORT_ORDER);
	const thoughtValues = flattenConfigOptionValues(thoughtOption?.options);
	for (let i = 0; i < thoughtValues.length; i++) {
		const opt = thoughtValues[i];
		const lower = opt.value.toLowerCase();
		knownEffortIds.add(lower);
		effortOrderOverrides.set(lower, i);
		if (opt.name?.trim()) effortLabelOverrides.set(lower, opt.name.trim());
	}
	const currentModelId = modelOption?.currentValue?.trim() ?? "";
	const currentEffortId = thoughtOption?.currentValue?.trim() ?? "";
	const availableModels = session.models?.availableModels ?? [];
	const modelValues = flattenConfigOptionValues(modelOption?.options);
	if (modelValues.length > 0) {
		const baseModelIds = new Set(modelValues.map((o) => o.value));
		const currentThoughtEfforts = thoughtValues.map((opt) => ({
			id: opt.value,
			label: opt.name?.trim() || formatEffortLabel(opt.value, effortLabelOverrides)
		}));
		const models = modelValues.map((opt) => {
			const id = opt.value;
			const label = opt.name?.trim() || id;
			if (id === currentModelId && currentThoughtEfforts.length > 0) {
				const defaultEffort = currentThoughtEfforts.some((e) => e.id === currentEffortId) ? currentEffortId : currentThoughtEfforts[0].id;
				return {
					id,
					label,
					efforts: currentThoughtEfforts,
					...defaultEffort ? { effort: defaultEffort } : {}
				};
			}
			if (availableModels.length > 0) {
				const prefix = `${id}-`;
				const seenEfforts = /* @__PURE__ */ new Set();
				const matchedEffortIds = [];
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
					return {
						id,
						label,
						efforts: matchedEffortIds.slice().sort((a, b) => effortSortRank(a, effortOrderOverrides) - effortSortRank(b, effortOrderOverrides)).map((effortId) => ({
							id: effortId,
							label: formatEffortLabel(effortId, effortLabelOverrides)
						})),
						effort: defaultEffort
					};
				}
				return {
					id,
					label,
					efforts: []
				};
			}
			if (currentThoughtEfforts.length > 0) {
				const defaultEffort = currentThoughtEfforts.some((e) => e.id === currentEffortId) ? currentEffortId : currentThoughtEfforts[0].id;
				return {
					id,
					label,
					efforts: currentThoughtEfforts,
					...defaultEffort ? { effort: defaultEffort } : {}
				};
			}
			return {
				id,
				label,
				efforts: []
			};
		});
		return {
			defaultCurrent: currentModelId || models[0]?.id || "",
			models
		};
	}
	if (availableModels.length > 0) {
		const grouped = groupModelVariants(availableModels.map((m) => ({
			id: m.modelId,
			label: m.name?.trim() || m.modelId
		})));
		const currentFromAvailable = session.models?.currentModelId?.trim() ?? "";
		const matchedCurrent = EFFORT_SUFFIX_RE.exec(currentFromAvailable);
		return {
			defaultCurrent: currentModelId || (matchedCurrent && grouped.models.some((m) => m.id === matchedCurrent[1]) ? matchedCurrent[1] : currentFromAvailable) || grouped.defaultCurrent,
			models: grouped.models
		};
	}
	return {
		defaultCurrent: currentModelId,
		models: []
	};
}
function buildAgentModelsResponse(catalog, agent, providerDefaults) {
	const configuredModel = normalizeConfig(agent?.config).model.trim();
	const providerDefaultModel = providerDefaults.model && catalog.models.some((m) => m.id === providerDefaults.model) ? providerDefaults.model : "";
	return {
		current: configuredModel || providerDefaultModel || catalog.defaultCurrent || catalog.models[0]?.id || "",
		models: catalog.models.map((m) => ({
			id: m.id,
			label: m.label,
			efforts: m.efforts.map((e) => ({
				id: e.id,
				label: e.label
			})),
			...m.effort !== void 0 ? { effort: m.effort } : {}
		}))
	};
}
function createAntigravityProvider(ctx) {
	const listeners = /* @__PURE__ */ new Set();
	const defaultListeners = /* @__PURE__ */ new Set();
	const renewalListeners = /* @__PURE__ */ new Set();
	const activeProbeClients = /* @__PURE__ */ new Set();
	const FOCUS_RENEWAL_COOLDOWN_MS = 1500;
	let detachFocusRenewalCheck;
	let lastFocusCheckAt = 0;
	let disposed = false;
	let hasChecked = false;
	let versionText = null;
	let useMiseFallback = false;
	let checkSeq = 0;
	let cachedCatalog = null;
	let lastDiscoveryFailureAt = 0;
	let inFlightProbe = null;
	let currentDefaults = readStoredProviderDefaults(ctx.agents?.storage?.get?.(PROVIDER_DEFAULTS_STORAGE_KEY));
	function notifyDefaults() {
		for (const listener of Array.from(defaultListeners)) try {
			listener();
		} catch {}
	}
	async function saveDefaults(next) {
		const trimmedModel = next.model.trim();
		const trimmedEffort = next.effort.trim();
		const isBuiltInDefault = !trimmedModel && !trimmedEffort || trimmedModel === DEFAULT_PROVIDER_DEFAULTS.model && trimmedEffort === DEFAULT_PROVIDER_DEFAULTS.effort;
		const normalized = isBuiltInDefault ? DEFAULT_PROVIDER_DEFAULTS : Object.freeze({
			model: trimmedModel,
			effort: trimmedEffort
		});
		const payload = isBuiltInDefault ? null : JSON.stringify({
			version: 1,
			model: normalized.model,
			effort: normalized.effort
		});
		if (ctx.agents?.storage?.set) await ctx.agents.storage.set(PROVIDER_DEFAULTS_STORAGE_KEY, payload);
		currentDefaults = normalized;
		notifyDefaults();
	}
	let currentSnapshot = isDesktopHost(ctx, { requireRunCommand: true }) ? Object.freeze({ readiness: "checking" }) : Object.freeze({
		readiness: "attention",
		attentionLabel: "Buzz Desktop required",
		attentionDescription: DESKTOP_ONLY_GUIDANCE
	});
	function notify() {
		for (const listener of Array.from(listeners)) try {
			listener();
		} catch {}
	}
	function setSnapshot(next) {
		currentSnapshot = Object.freeze(next);
		notify();
	}
	function notifyCredentialsRenewed() {
		if (disposed || renewalListeners.size === 0) return;
		for (const listener of Array.from(renewalListeners)) try {
			listener();
		} catch {}
	}
	function syncFocusRenewalListener() {
		if (disposed || renewalListeners.size === 0) {
			if (detachFocusRenewalCheck) {
				detachFocusRenewalCheck();
				detachFocusRenewalCheck = void 0;
			}
			return;
		}
		if (detachFocusRenewalCheck) return;
		const win = globalThis.window;
		if (typeof win?.addEventListener !== "function" || typeof win?.removeEventListener !== "function") return;
		const onFocus = () => {
			if (disposed || renewalListeners.size === 0 || inFlightProbe) return;
			const now = Date.now();
			if (now - lastFocusCheckAt < FOCUS_RENEWAL_COOLDOWN_MS) return;
			lastFocusCheckAt = now;
			check();
		};
		win.addEventListener("focus", onFocus);
		detachFocusRenewalCheck = () => {
			win.removeEventListener("focus", onFocus);
		};
	}
	function cacheCatalog(catalog, source) {
		if (catalog.models.length === 0) return;
		cachedCatalog = {
			catalog,
			fetchedAt: Date.now(),
			source
		};
	}
	async function runAcpSessionProbe(workspace, sandbox) {
		if (disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
		const cwd = await resolveWorkspaceDir(ctx.host, workspace, {
			create: true,
			fallbackOnError: true
		});
		if (disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
		const client = await AcpClient.spawn(ctx.host, {
			sandbox,
			includeDefaultCustomizations: true,
			cwd,
			useMise: useMiseFallback,
			readOnly: true
		});
		if (disposed) {
			await client.kill();
			throw new Error(DISPOSED_RUNTIME_ERROR);
		}
		activeProbeClients.add(client);
		let sessionId;
		try {
			await client.initialize();
			const session = await client.sessionNew({
				cwd,
				mcpServers: []
			});
			sessionId = session.sessionId;
			return session;
		} finally {
			if (sessionId && client.isAlive()) try {
				await client.sessionClose(sessionId);
			} catch {}
			activeProbeClients.delete(client);
			await client.kill();
		}
	}
	async function discoverViaAcp(workspace, sandbox) {
		const catalog = parseSessionModels(await runAcpSessionProbe(workspace, sandbox));
		cacheCatalog(catalog, "acp");
		lastDiscoveryFailureAt = 0;
		return catalog;
	}
	async function check() {
		hasChecked = true;
		const seq = ++checkSeq;
		cachedCatalog = null;
		lastDiscoveryFailureAt = 0;
		useMiseFallback = false;
		if (!isDesktopHost(ctx, { requireRunCommand: true })) {
			setSnapshot({
				readiness: "attention",
				attentionLabel: "Buzz Desktop required",
				attentionDescription: DESKTOP_ONLY_GUIDANCE
			});
			return;
		}
		setSnapshot({ readiness: "checking" });
		let versionOutput = null;
		let desktopUnavailable = false;
		try {
			versionOutput = await ctx.host.runCommand("agy-version");
		} catch (err) {
			if (isDesktopUnavailableError(err)) desktopUnavailable = true;
			versionOutput = null;
		}
		if (disposed || seq !== checkSeq) return;
		if (desktopUnavailable) {
			versionText = null;
			setSnapshot({
				readiness: "attention",
				attentionLabel: "Buzz Desktop required",
				attentionDescription: DESKTOP_ONLY_GUIDANCE
			});
			return;
		}
		let parsedVersion = versionOutput?.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
		if (!parsedVersion && !desktopUnavailable && await detectMise(ctx.host)) try {
			const miseParsedVersion = (await ctx.host.runCommand("agy-version-mise"))?.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
			if (miseParsedVersion) {
				parsedVersion = miseParsedVersion;
				useMiseFallback = true;
			}
		} catch (err) {
			if (isDesktopUnavailableError(err)) desktopUnavailable = true;
		}
		if (disposed || seq !== checkSeq) return;
		if (desktopUnavailable) {
			versionText = null;
			setSnapshot({
				readiness: "attention",
				attentionLabel: "Buzz Desktop required",
				attentionDescription: DESKTOP_ONLY_GUIDANCE
			});
			return;
		}
		if (!parsedVersion) {
			versionText = null;
			setSnapshot({
				readiness: "attention",
				attentionLabel: "Install Antigravity CLI",
				attentionDescription: INSTALL_GUIDANCE
			});
			return;
		}
		versionText = parsedVersion;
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
					attentionDescription: AUTH_GUIDANCE
				});
				return;
			}
			setSnapshot({
				readiness: "attention",
				attentionLabel: "Antigravity unavailable",
				attentionDescription: `Antigravity ACP check failed: ${err instanceof Error ? err.message : String(err)}. Verify \`agy\` is installed and signed in via \`agy\` or \`agy acp --login\` (or set \`GEMINI_API_KEY\`).`
			});
		} finally {
			if (inFlightProbe === probePromise) inFlightProbe = null;
		}
	}
	async function models(agent) {
		if (agent?.protection) return buildAgentModelsResponse({
			defaultCurrent: "",
			models: []
		}, agent, currentDefaults);
		if (cachedCatalog && Date.now() - cachedCatalog.fetchedAt < 3e5) return buildAgentModelsResponse(cachedCatalog.catalog, agent, currentDefaults);
		if (inFlightProbe) try {
			const catalog = await inFlightProbe;
			if (catalog.models.length > 0) return buildAgentModelsResponse(catalog, agent, currentDefaults);
		} catch {}
		const acpInCooldown = lastDiscoveryFailureAt > 0 && Date.now() - lastDiscoveryFailureAt < 15e3;
		if (!disposed && !acpInCooldown && typeof ctx.host?.spawn === "function") {
			const probePromise = discoverViaAcp(DEFAULT_CONFIG.workspace, true);
			inFlightProbe = probePromise;
			try {
				const catalog = await probePromise;
				if (!disposed) {
					if (currentSnapshot.readiness === "checking") setSnapshot({ readiness: "ready" });
					notifyCredentialsRenewed();
				}
				if (catalog.models.length > 0) return buildAgentModelsResponse(catalog, agent, currentDefaults);
			} catch {
				lastDiscoveryFailureAt = Date.now();
			} finally {
				if (inFlightProbe === probePromise) inFlightProbe = null;
			}
		}
		if (!disposed && typeof ctx.host?.runCommand === "function") {
			const commands = useMiseFallback ? ["agy-models-mise", "agy-models"] : ["agy-models"];
			const tryTsvCommand = async (commandId) => {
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
				} catch {}
			};
			for (const commandId of commands) {
				const result = await tryTsvCommand(commandId);
				if (result) return result;
			}
			if (!useMiseFallback && !disposed && await detectMise(ctx.host)) {
				const result = await tryTsvCommand("agy-models-mise");
				if (result) return result;
			}
		}
		return buildAgentModelsResponse({
			defaultCurrent: "",
			models: []
		}, agent, currentDefaults);
	}
	const provider = {
		snapshot: () => currentSnapshot,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		check
	};
	function ensureChecked() {
		if (disposed || hasChecked || currentSnapshot.readiness !== "checking") return;
		check();
	}
	async function dispose() {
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
		dispose
	};
}
// src/queue-toggle.tsx
var QUEUE_TOGGLE_SHORTCUT_ID = "toggle-queue-next";
var QUEUE_TOGGLE_TOOL_ID = "antigravity-queue-next";
function threadKeyFor(channelId, threadRootId) {
	return `${channelId}\u0000${threadRootId}`;
}
function createQueueToggleStore() {
	const armed = /* @__PURE__ */ new Map();
	const listeners = /* @__PURE__ */ new Set();
	function notify() {
		for (const listener of Array.from(listeners)) try {
			listener();
		} catch {}
	}
	function isArmed(channelId, threadRootId) {
		if (!channelId || !threadRootId) return false;
		return armed.has(threadKeyFor(channelId, threadRootId));
	}
	function arm(channelId, threadRootId) {
		if (!channelId || !threadRootId) return;
		const key = threadKeyFor(channelId, threadRootId);
		if (armed.has(key)) return;
		armed.set(key, {
			channelId,
			threadRootId
		});
		notify();
	}
	function disarm(channelId, threadRootId) {
		if (!channelId || !threadRootId) return;
		if (armed.delete(threadKeyFor(channelId, threadRootId))) notify();
	}
	function toggle(channelId, threadRootId) {
		if (!channelId || !threadRootId) return false;
		const key = threadKeyFor(channelId, threadRootId);
		if (armed.delete(key)) {
			notify();
			return false;
		}
		armed.set(key, {
			channelId,
			threadRootId
		});
		notify();
		return true;
	}
	function consume(channelId, threadRootId) {
		if (!channelId || !threadRootId) return false;
		const key = threadKeyFor(channelId, threadRootId);
		if (!armed.delete(key)) return false;
		notify();
		return true;
	}
	function pruneInactive(isWorking) {
		let changed = false;
		for (const [key, entry] of Array.from(armed.entries())) if (!isWorking(entry.channelId, entry.threadRootId)) {
			armed.delete(key);
			changed = true;
		}
		if (changed) notify();
	}
	function subscribe(listener) {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}
	function clear() {
		if (armed.size === 0) return;
		armed.clear();
		notify();
	}
	return {
		isArmed,
		arm,
		disarm,
		toggle,
		consume,
		pruneInactive,
		subscribe,
		clear
	};
}
function readPluginUi$1(ctx) {
	try {
		const candidate = ctx.reflect?.get?.("ui");
		if (candidate && typeof candidate === "object") return candidate;
	} catch {}
}
function readShortcuts(ctx) {
	if (typeof ctx.shortcuts?.register === "function") return ctx.shortcuts;
	try {
		const candidate = ctx.reflect?.get?.("shortcuts");
		if (candidate && typeof candidate === "object" && typeof candidate.register === "function") return candidate;
	} catch {}
}
function composerContainerOf(el) {
	if (!el || typeof el.closest !== "function") return null;
	return el.closest("form[data-message-composer]") ?? el.closest("form") ?? null;
}
function paneContainerOf(el) {
	if (!el || typeof el.closest !== "function") return null;
	return el.closest("[data-panel-workspace]") ?? el.closest("[data-main-workspace]") ?? null;
}
function extractAddressedPubkeys(props) {
	const list = props.audience?.recipients ?? props.recipients;
	if (!list || list.length === 0) return void 0;
	const pubkeys = [];
	for (const recipient of list) if (recipient?.pubkey) pubkeys.push(recipient.pubkey);
	return pubkeys.length > 0 ? pubkeys : void 0;
}
function registerQueueToggle(ctx, deps) {
	const React = ctx.react;
	const { store, hasWorkingAgentInThread, subscribeWorkState } = deps;
	const mountedComposers = /* @__PURE__ */ new Set();
	const unsubscribeWork = subscribeWorkState(() => {
		store.pruneInactive((channelId, threadRootId) => hasWorkingAgentInThread(channelId, threadRootId));
	});
	function resolveFocusedThreadComposer() {
		if (mountedComposers.size === 0) return void 0;
		const activeEl = globalThis.document?.activeElement ?? null;
		if (!activeEl) return void 0;
		const activeForm = composerContainerOf(activeEl);
		if (activeForm) {
			for (const entry of mountedComposers) {
				if (!entry.isWorking()) continue;
				const entryForm = composerContainerOf(entry.getElement());
				if (entryForm && entryForm === activeForm) return entry;
			}
			return;
		}
		if (!(typeof activeEl.closest === "function" && Boolean(activeEl.closest("[data-message-composer][data-thread]") ?? activeEl.closest("[data-composer-surface][data-thread]")))) return void 0;
		const activePane = paneContainerOf(activeEl);
		const candidates = [];
		for (const entry of mountedComposers) {
			if (!entry.isWorking()) continue;
			if (activePane) {
				const entryPane = paneContainerOf(entry.getElement());
				if (entryPane && entryPane !== activePane) continue;
			}
			candidates.push(entry);
		}
		return candidates.length === 1 ? candidates[0] : void 0;
	}
	function QueueIcon() {
		return /* @__PURE__ */ React.createElement("svg", {
			width: 12,
			height: 12,
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: "1.6",
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": true,
			style: { flexShrink: 0 }
		}, /* @__PURE__ */ React.createElement("circle", {
			cx: "8",
			cy: "8",
			r: "6"
		}), /* @__PURE__ */ React.createElement("path", { d: "M8 4.8V8l2.2 1.4" }));
	}
	function QueueNextPill(props) {
		const channelId = props.channelId?.trim() || "";
		const threadRootId = props.threadRootId?.trim() || "";
		const isThread = channelId.length > 0 && threadRootId.length > 0;
		const addressedPubkeys = extractAddressedPubkeys(props);
		const anchorRef = React.useRef(null);
		const [, setTick] = React.useState(0);
		const isWorkingNow = () => isThread && !props.disabled && hasWorkingAgentInThread(channelId, threadRootId, addressedPubkeys);
		const entryRef = React.useRef(null);
		if (!entryRef.current) entryRef.current = {
			channelId,
			threadRootId,
			getElement: () => anchorRef.current,
			isWorking: isWorkingNow
		};
		else {
			entryRef.current.channelId = channelId;
			entryRef.current.threadRootId = threadRootId;
			entryRef.current.isWorking = isWorkingNow;
		}
		React.useEffect(() => {
			const bump = () => setTick((n) => n + 1);
			const unsubStore = store.subscribe(bump);
			const unsubWork = subscribeWorkState(bump);
			const entry = entryRef.current;
			if (isThread && entry) mountedComposers.add(entry);
			return () => {
				if (entry) mountedComposers.delete(entry);
				unsubStore();
				unsubWork();
			};
		}, [
			isThread,
			channelId,
			threadRootId
		]);
		if (!isThread || props.disabled) return null;
		if (!hasWorkingAgentInThread(channelId, threadRootId, addressedPubkeys)) return null;
		if (!store.isArmed(channelId, threadRootId)) return /* @__PURE__ */ React.createElement("span", {
			ref: (node) => {
				anchorRef.current = node ?? null;
			},
			"aria-hidden": true,
			"data-antigravity-queue-anchor": "",
			style: { display: "none" }
		});
		const ui = readPluginUi$1(ctx);
		const pillContent = /* @__PURE__ */ React.createElement("span", { style: {
			display: "inline-flex",
			alignItems: "center",
			gap: "4px"
		} }, /* @__PURE__ */ React.createElement(QueueIcon, null), /* @__PURE__ */ React.createElement("span", null, "Queue"), /* @__PURE__ */ React.createElement("span", {
			"aria-hidden": true,
			style: {
				opacity: .72,
				fontSize: "11px"
			}
		}, "×"));
		const handleCancelQueue = () => {
			store.disarm(channelId, threadRootId);
			props.focus?.();
		};
		if (typeof ui?.Badge === "function") {
			const Badge = ui.Badge;
			return /* @__PURE__ */ React.createElement("button", {
				ref: (node) => {
					anchorRef.current = node ?? null;
				},
				type: "button",
				"aria-pressed": true,
				"aria-label": "Queue next message enabled. Click or press Ctrl+Q to steer instead.",
				title: "Next message will queue behind the active turn (Ctrl+Q or click to steer instead)",
				"data-antigravity-queue-pill": "armed",
				onClick: handleCancelQueue,
				style: {
					display: "inline-flex",
					alignItems: "center",
					padding: 0,
					border: "none",
					background: "transparent",
					cursor: "pointer",
					font: "inherit",
					lineHeight: 1
				}
			}, /* @__PURE__ */ React.createElement(Badge, { tone: "warning" }, pillContent));
		}
		return /* @__PURE__ */ React.createElement("button", {
			ref: (node) => {
				anchorRef.current = node ?? null;
			},
			type: "button",
			"aria-pressed": true,
			"aria-label": "Queue next message enabled. Click or press Ctrl+Q to steer instead.",
			title: "Next message will queue behind the active turn (Ctrl+Q or click to steer instead)",
			"data-antigravity-queue-pill": "armed",
			onClick: handleCancelQueue,
			style: {
				display: "inline-flex",
				alignItems: "center",
				gap: "4px",
				padding: "2px 8px",
				borderRadius: "var(--radius-capsule, 999px)",
				border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.18))",
				background: "var(--affordance-subtle, rgba(255, 255, 255, 0.1))",
				color: "var(--text-standard, inherit)",
				font: "inherit",
				fontSize: "12px",
				fontWeight: 500,
				lineHeight: 1.4,
				cursor: "pointer",
				whiteSpace: "nowrap"
			}
		}, pillContent);
	}
	if (typeof ctx.conversation?.registerTool === "function") ctx.conversation.registerTool({
		id: QUEUE_TOGGLE_TOOL_ID,
		title: "Queue next message",
		order: 50,
		...ctx.conversation.sendTools === true ? { placement: "send" } : {},
		component: QueueNextPill
	});
	const shortcuts = readShortcuts(ctx);
	if (shortcuts) shortcuts.register({
		id: QUEUE_TOGGLE_SHORTCUT_ID,
		title: "Toggle queue next message (Antigravity)",
		binding: [{
			key: "q",
			ctrl: true
		}, {
			key: "q",
			alt: true,
			shift: true
		}],
		allowInEditable: true,
		when: () => resolveFocusedThreadComposer() !== void 0,
		run: () => {
			const focused = resolveFocusedThreadComposer();
			if (!focused) return;
			store.toggle(focused.channelId, focused.threadRootId);
		}
	});
	return {
		store,
		dispose() {
			unsubscribeWork();
			mountedComposers.clear();
			store.clear();
		}
	};
}
// src/activity.ts
var MAX_TARGET_LENGTH = 60;
function truncateTarget(text) {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= MAX_TARGET_LENGTH) return collapsed;
	return `${collapsed.slice(0, 59)}…`;
}
function basenameOf(filePath) {
	const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
	const lastSlash = normalized.lastIndexOf("/");
	return (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized) || normalized;
}
var BUZZ_TOOL_PREFIX_RE = /^(?:mcp__buzz__|mcp_buzz_|buzz__+|buzz\.|buzz:\s*)(.+)$/i;
var BUZZ_EXACT_TOOL_RE = /^(?:run\s+)?(?:mcp_+buzz_+|buzz__+|buzz\.|buzz:\s*)([a-z][a-z0-9_]*)$/i;
function normalizeToolStep(update) {
	let raw = nonEmptyString(update.name) ?? nonEmptyString(update.title) ?? nonEmptyString(update.kind) ?? "tool";
	raw = raw.replace(/^run\s+/i, "").trim();
	const buzzMatch = BUZZ_TOOL_PREFIX_RE.exec(raw);
	if (buzzMatch) return {
		tool: buzzMatch[1],
		origin: "buzz"
	};
	const doublePrefix = /^mcp__[^_]+__(.+)$/i.exec(raw);
	if (doublePrefix) return { tool: doublePrefix[1] };
	const singlePrefix = /^mcp_[^_]+_(.+)$/i.exec(raw);
	if (singlePrefix) return { tool: singlePrefix[1] };
	return { tool: raw };
}
function normalizeToolName(update) {
	return normalizeToolStep(update).tool;
}
/** Formats Buzz MCP tool names as `mcp__buzz__<tool>` so host ActivityTranscript renders readable titles. */
function formatTranscriptToolTitle(update, fallbackTitle) {
	const candidates = [nonEmptyString(update.name), nonEmptyString(update.title)];
	for (const candidate of candidates) {
		if (!candidate) continue;
		const match = BUZZ_EXACT_TOOL_RE.exec(candidate.trim());
		if (match) return `mcp__buzz__${match[1].toLowerCase()}`;
	}
	return nonEmptyString(update.title) ?? (nonEmptyString(update.name) && (!fallbackTitle || fallbackTitle === "tool") ? normalizeToolName(update) : void 0) ?? fallbackTitle ?? "tool";
}
function extractToolTarget(update) {
	const input = isRecord(update.rawInput) ? update.rawInput : isRecord(update.args) ? update.args : void 0;
	if (input) {
		for (const key of [
			"file_path",
			"filePath",
			"path",
			"target_file",
			"filename"
		]) {
			const p = nonEmptyString(input[key]);
			if (p) return truncateTarget(basenameOf(p));
		}
		for (const key of [
			"command",
			"cmd",
			"CommandLine"
		]) {
			const cmd = nonEmptyString(input[key]);
			if (cmd) return truncateTarget(cmd);
		}
		for (const key of [
			"pattern",
			"query",
			"url",
			"glob"
		]) {
			const val = nonEmptyString(input[key]);
			if (val) return truncateTarget(val);
		}
		for (const key of ["toolSummary", "description"]) {
			const summary = nonEmptyString(input[key]);
			if (summary) return truncateTarget(summary);
		}
	}
	if (Array.isArray(update.locations)) {
		for (const loc of update.locations) if (isRecord(loc)) {
			const p = nonEmptyString(loc.path);
			if (p) return truncateTarget(basenameOf(p));
		}
	}
}
function createTurnActivityTracker(callbacks) {
	let assistantText = "";
	let lastStepKey;
	let emittedTitle;
	function emitStep(tool, target, origin) {
		const cleanTarget = target && target.length > 0 ? target : void 0;
		const key = `${origin ?? ""}:${tool}\0${cleanTarget ?? ""}`;
		if (key === lastStepKey) return;
		lastStepKey = key;
		callbacks.onStep?.(tool, cleanTarget, origin);
	}
	function handleUpdate(update) {
		switch (typeof update.sessionUpdate === "string" ? update.sessionUpdate : "") {
			case "agent_thought_chunk":
				emitStep("thinking");
				break;
			case "agent_message_chunk": {
				const content = isRecord(update.content) ? update.content : void 0;
				if (content && content.type === "text" && typeof content.text === "string") {
					assistantText += content.text;
					if (content.text.length > 0) emitStep("writing reply");
				}
				break;
			}
			case "tool_call":
			case "tool_call_update": {
				const status = typeof update.status === "string" ? update.status : "";
				if (status === "completed" || status === "failed" || status === "cancelled") break;
				const { tool, origin } = normalizeToolStep(update);
				emitStep(tool, extractToolTarget(update), origin);
				break;
			}
			case "session_info_update": {
				const title = nonEmptyString(update.title);
				if (title && emittedTitle === void 0) {
					emittedTitle = title;
					callbacks.onNamed?.(title);
				}
				break;
			}
		}
	}
	return {
		handleUpdate,
		getAssistantText: () => assistantText,
		resetAssistantText: () => {
			assistantText = "";
		},
		resetLastStep: () => {
			lastStepKey = void 0;
		},
		getTitle: () => emittedTitle
	};
}
// src/bindings.ts
var SESSIONS_STORAGE_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";
function storageKeyFor$1(agentKey) {
	return `${SESSIONS_STORAGE_PREFIX}${agentKey}`;
}
function parseConversationKey(conversationKey) {
	const slash = conversationKey.indexOf("/");
	if (slash === -1) return { channelId: conversationKey };
	const channelId = conversationKey.slice(0, slash);
	const root = conversationKey.slice(slash + 1);
	return root.length > 0 ? {
		channelId,
		root
	} : { channelId };
}
function parseBindingsJson(raw) {
	const map = /* @__PURE__ */ new Map();
	if (!raw) return map;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return map;
	}
	if (!isRecord(parsed)) return map;
	const entries = [];
	let index = 0;
	for (const [convKey, value] of Object.entries(parsed)) {
		if (!convKey || !isRecord(value)) continue;
		const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
		const workspace = typeof value.workspace === "string" ? value.workspace : "";
		const cursor = typeof value.cursor === "string" ? value.cursor : "";
		const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
		if (!sessionId) continue;
		const binding = {
			sessionId,
			workspace,
			cursor,
			updatedAt,
			...typeof value.channelId === "string" && value.channelId.length > 0 ? { channelId: value.channelId } : {},
			...typeof value.root === "string" && value.root.length > 0 ? { root: value.root } : {},
			...typeof value.where === "string" && value.where.trim().length > 0 ? { where: value.where.trim() } : {},
			...typeof value.model === "string" && value.model.trim().length > 0 ? { model: value.model.trim() } : {},
			...typeof value.effort === "string" && value.effort.trim().length > 0 ? { effort: value.effort.trim() } : {},
			...typeof value.contextTokens === "number" && Number.isFinite(value.contextTokens) && value.contextTokens >= 0 ? { contextTokens: value.contextTokens } : {}
		};
		entries.push([
			convKey,
			binding,
			index++
		]);
	}
	entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt || a[2] - b[2]);
	const start = Math.max(0, entries.length - 200);
	for (let i = start; i < entries.length; i++) map.set(entries[i][0], entries[i][1]);
	return map;
}
function serializeBindingsMap(map) {
	const out = {};
	for (const [convKey, binding] of map.entries()) out[convKey] = binding;
	return JSON.stringify(out);
}
function createConversationBindingStore(storage) {
	const cache = /* @__PURE__ */ new Map();
	const writeChains = /* @__PURE__ */ new Map();
	const activeByAgent = /* @__PURE__ */ new Map();
	const listeners = /* @__PURE__ */ new Set();
	function notify() {
		for (const listener of Array.from(listeners)) try {
			listener();
		} catch {}
	}
	function readSyncMap(agentKey) {
		const cached = cache.get(agentKey);
		if (cached) return cached;
		return parseBindingsJson(storage.get(storageKeyFor$1(agentKey)));
	}
	async function ensureMap(agentKey) {
		const cached = cache.get(agentKey);
		if (cached) return cached;
		const key = storageKeyFor$1(agentKey);
		const raw = storage.get(key) ?? await storage.read(key);
		const rechecked = cache.get(agentKey);
		if (rechecked) return rechecked;
		const loaded = parseBindingsJson(raw);
		cache.set(agentKey, loaded);
		return loaded;
	}
	function enqueueWrite(agentKey, value) {
		const key = storageKeyFor$1(agentKey);
		const next = (writeChains.get(agentKey) ?? Promise.resolve()).catch(() => {}).then(() => storage.set(key, value));
		writeChains.set(agentKey, next);
		const cleanup = () => {
			if (writeChains.get(agentKey) === next) writeChains.delete(agentKey);
		};
		next.then(cleanup, cleanup);
		return next;
	}
	async function get(agentKey, conversationKey) {
		return (await ensureMap(agentKey)).get(conversationKey);
	}
	async function set(agentKey, conversationKey, binding) {
		const map = await ensureMap(agentKey);
		map.delete(conversationKey);
		map.set(conversationKey, binding);
		while (map.size > 200) {
			const oldestKey = map.keys().next().value;
			if (oldestKey === void 0) break;
			map.delete(oldestKey);
		}
		const serialized = serializeBindingsMap(map);
		notify();
		try {
			await enqueueWrite(agentKey, serialized);
		} catch (err) {
			if (cache.get(agentKey) === map) cache.delete(agentKey);
			notify();
			throw err;
		}
	}
	async function remove(agentKey, conversationKey) {
		const map = await ensureMap(agentKey);
		if (!map.delete(conversationKey)) return;
		const payload = map.size === 0 ? null : serializeBindingsMap(map);
		notify();
		try {
			await enqueueWrite(agentKey, payload);
		} catch (err) {
			if (cache.get(agentKey) === map) cache.delete(agentKey);
			notify();
			throw err;
		}
	}
	async function clearAgent(agentKey) {
		const empty = /* @__PURE__ */ new Map();
		cache.set(agentKey, empty);
		activeByAgent.delete(agentKey);
		notify();
		await enqueueWrite(agentKey, null);
		if (cache.get(agentKey) === empty && empty.size === 0) cache.delete(agentKey);
	}
	function markActive(agentKey, conversationKey, info) {
		let agentActive = activeByAgent.get(agentKey);
		if (!agentActive) {
			agentActive = /* @__PURE__ */ new Map();
			activeByAgent.set(agentKey, agentActive);
		}
		agentActive.set(conversationKey, info);
		notify();
	}
	function markInactive(agentKey, conversationKey) {
		const agentActive = activeByAgent.get(agentKey);
		if (!agentActive || !agentActive.delete(conversationKey)) return;
		if (agentActive.size === 0) activeByAgent.delete(agentKey);
		notify();
	}
	const sessions = {
		list(agentKey) {
			const result = [];
			const activeMap = activeByAgent.get(agentKey);
			const seenKeys = /* @__PURE__ */ new Set();
			if (activeMap) for (const [convKey, info] of activeMap.entries()) {
				seenKeys.add(convKey);
				result.push({
					working: true,
					session: {
						channelId: info.channelId,
						...info.root ? { root: info.root } : {},
						at: info.startedAt,
						status: "Working"
					}
				});
			}
			const savedMap = readSyncMap(agentKey);
			for (const [convKey, binding] of savedMap.entries()) {
				if (seenKeys.has(convKey)) continue;
				const parsed = parseConversationKey(convKey);
				const channelId = binding.channelId ?? parsed.channelId;
				const root = binding.root ?? parsed.root;
				result.push({
					working: false,
					session: {
						channelId,
						...root ? { root } : {},
						at: binding.updatedAt,
						status: "Idle"
					}
				});
			}
			result.sort((a, b) => {
				const atDiff = (b.session.at ?? 0) - (a.session.at ?? 0);
				if (atDiff !== 0) return atDiff;
				if (a.working !== b.working) return a.working ? -1 : 1;
				return 0;
			});
			return result.map((r) => r.session);
		},
		async ready(agentKey, _conversation) {
			const pendingWrite = writeChains.get(agentKey);
			if (pendingWrite) await pendingWrite.catch(() => {});
			await ensureMap(agentKey);
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}
	};
	function getConversationLabel(agentKey, conversationKey) {
		const active = activeByAgent.get(agentKey)?.get(conversationKey)?.where;
		if (active) return active;
		const saved = readSyncMap(agentKey).get(conversationKey)?.where;
		if (saved) return saved;
		const parsed = parseConversationKey(conversationKey);
		if (parsed.root) return activeByAgent.get(agentKey)?.get(parsed.channelId)?.where ?? readSyncMap(agentKey).get(parsed.channelId)?.where;
	}
	return {
		get,
		set,
		delete: remove,
		clearAgent,
		markActive,
		markInactive,
		getConversationLabel,
		sessions
	};
}
// src/mcp-wrapper.ts
var ANSWERING_BUZZ_TOOLS = /* @__PURE__ */ new Set([
	"send",
	"reply_in_subthread",
	"edit",
	"react"
]);
var MESSAGE_POSTING_TOOLS = /* @__PURE__ */ new Set(["send", "reply_in_subthread"]);
function extractSentEventIds(text) {
	const ids = [];
	for (const match of text.matchAll(/\bsent ([0-9a-f]{64})\b/g)) if (match[1]) ids.push(match[1]);
	return ids;
}
function extractSentEventIdFromMcpResult(result) {
	if (typeof result === "string") return extractSentEventIds(result)[0];
	if (!isRecord(result)) return void 0;
	if (Array.isArray(result.content)) {
		for (const entry of result.content) if (isRecord(entry) && typeof entry.text === "string") {
			const id = extractSentEventIds(entry.text)[0];
			if (id) return id;
		}
	}
	try {
		return extractSentEventIds(JSON.stringify(result))[0];
	} catch {
		return;
	}
}
function didToolCallSucceed(response) {
	if (!isRecord(response)) return false;
	if ("error" in response && response.error !== void 0 && response.error !== null) return false;
	if (!("result" in response)) return false;
	const result = response.result;
	if (isRecord(result) && result.isError === true) return false;
	return true;
}
function wrapBuzzMcpHandler(baseHandler, onToolCall) {
	let answered = false;
	let generation = 0;
	const handler = async (message) => {
		const msg = isRecord(message) ? message : null;
		const isNotification = msg !== null && (msg.id === void 0 || msg.id === null);
		const callGeneration = generation;
		const response = await baseHandler(message);
		if (isNotification) return;
		if (msg !== null && msg.method === "tools/call") {
			const params = isRecord(msg.params) ? msg.params : null;
			const toolName = typeof params?.name === "string" ? params.name : "";
			if (toolName) {
				const succeeded = didToolCallSucceed(response);
				const isAnswering = ANSWERING_BUZZ_TOOLS.has(toolName);
				const args = isRecord(params?.arguments) ? params.arguments : void 0;
				const meta = isRecord(params?._meta) ? params._meta : void 0;
				const toolCallId = typeof meta?.["agent-tool-call-request-id"] === "string" && meta["agent-tool-call-request-id"].trim().length > 0 ? meta["agent-tool-call-request-id"].trim() : void 0;
				const isFinal = succeeded && MESSAGE_POSTING_TOOLS.has(toolName) && args?.final === true;
				const postedText = typeof args?.text === "string" && args.text.trim().length > 0 ? args.text : void 0;
				const sentMessageId = succeeded && isRecord(response) ? extractSentEventIdFromMcpResult(response.result) : void 0;
				if (succeeded && isAnswering && callGeneration === generation) answered = true;
				onToolCall?.({
					toolName,
					succeeded,
					isAnswering,
					...isFinal ? { isFinal: true } : {},
					...toolCallId ? { toolCallId } : {},
					...postedText !== void 0 ? { postedText } : {},
					...sentMessageId ? { sentMessageId } : {}
				});
			}
		}
		return response;
	};
	return {
		handler,
		hasAnswered: () => answered,
		reset: () => {
			generation += 1;
			answered = false;
		}
	};
}
async function startBuzzMcpSession(ctx, agent, cwd, conversation, options) {
	const allowHostRead = options?.sandbox === false && typeof ctx.host.readFile === "function";
	const toolsOptions = {};
	if (allowHostRead) toolsOptions.read = (filePath) => ctx.host.readFile(validateWorkspaceRelativePath(filePath), { cwd });
	if (conversation) toolsOptions.workspaceAccess = true;
	if (options?.contextTokens) toolsOptions.contextTokens = options.contextTokens;
	const tracker = wrapBuzzMcpHandler(ctx.agents.harness.tools(agent, conversation, Object.keys(toolsOptions).length > 0 ? toolsOptions : void 0), options?.onToolCall);
	let server = await ctx.host.serveMcp(tracker.handler);
	return {
		tracker,
		mcpServers: [{
			type: "http",
			name: "buzz",
			url: server.url,
			headers: server.headers
		}],
		async close() {
			if (!server) return;
			const target = server;
			server = void 0;
			try {
				await target.close();
			} catch {}
		}
	};
}
// src/prompt.ts
var MESSAGE_TOKENS_TAG = "buzz-tokens-v1";
var MAX_TOKENS_BYTES = 16384;
var MAX_SINGLE_TOKEN_BYTES = 8192;
var MAX_TOKEN_COUNT = 32;
var textEncoder = new TextEncoder();
var STEER_NOTE = "\n\nNote: A new message arrived while you were working. Continue your in-progress work and incorporate the new message if it's relevant; if it's unrelated, you may briefly acknowledge it and carry on.";
var EVENT_TAG = "buzz-event";
var STEER_TAG = "new-message-arrived-while-you-were-working";
var LEADING_MENTIONS_RE = /^(\s*(?:(?:\[@[^\]]+\]\(nostr:[a-z0-9]+\)|nostr:(?:npub|nprofile)1[a-z0-9]+|@[\w.-]+)[:,]?\s+)*)/iu;
var QUEUE_COMMAND_RE = /^\/(?:queue|q)(?=\s)([\s\S]*)$/i;
var LEGACY_EVENT_REQUEST_RE = /^(\{[^\n]*\})\nRequest: ("[^\n]*")$/;
function quotedJson(value) {
	return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}
/**
* Detects a leading `/queue` or `/q` command (at the start of the message or
* immediately after leading Buzz mentions) and returns the message with only
* the command token removed. Bare `/q` or `/queue` with no body is ignored.
*/
function parseQueuePrefix(content) {
	const leading = LEADING_MENTIONS_RE.exec(content)?.[1] ?? "";
	const rest = content.slice(leading.length);
	const cmdMatch = QUEUE_COMMAND_RE.exec(rest);
	if (!cmdMatch) return {
		queued: false,
		stripped: content
	};
	const afterCmd = cmdMatch[1] ?? "";
	const body = afterCmd.trimStart();
	if (body.length === 0) return {
		queued: false,
		stripped: content
	};
	const prefixMentions = leading.trim();
	if (!prefixMentions) return {
		queued: true,
		stripped: body
	};
	return {
		queued: true,
		stripped: `${prefixMentions}${/^\r?\n/.test(afterCmd) ? "\n" : " "}${body}`
	};
}
function shouldQueueDelivery(delivery) {
	if (delivery.trigger.type !== "mention") return false;
	return parseQueuePrefix(delivery.trigger.event.content).queued;
}
function findSingleEventSection(turnText) {
	const startRe = /(?:^|\n)<buzz-event>\n/g;
	const endRe = /\n<\/buzz-event>(?=\n|$)/g;
	const starts = [];
	let match;
	while ((match = startRe.exec(turnText)) !== null) starts.push({ bodyStart: match.index + match[0].length });
	const ends = [];
	while ((match = endRe.exec(turnText)) !== null) ends.push({ bodyEnd: match.index });
	if (starts.length !== 1 || ends.length !== 1) return void 0;
	const { bodyStart } = starts[0];
	const { bodyEnd } = ends[0];
	if (bodyEnd < bodyStart) return void 0;
	return {
		bodyStart,
		bodyEnd
	};
}
/**
* Strips a leading `/queue` or `/q` prefix from a turn prompt before sending
* it to the agent. Rewrites the JSON `content` inside `<buzz-event>` for
* Buzz's XML-framed prompts, or strips directly for plain-text prompts.
*/
function stripQueuePrefixFromTurnPrompt(turnText) {
	const section = findSingleEventSection(turnText);
	if (section) {
		const trimmed = turnText.slice(section.bodyStart, section.bodyEnd).trim();
		const legacyMatch = LEGACY_EVENT_REQUEST_RE.exec(trimmed);
		if (legacyMatch?.[1] && legacyMatch[2]) try {
			const event = JSON.parse(legacyMatch[1]);
			const request = JSON.parse(legacyMatch[2]);
			if (isRecord(event) && typeof request === "string") {
				const parsedReq = parseQueuePrefix(request);
				const parsedContent = typeof event.content === "string" ? parseQueuePrefix(event.content) : void 0;
				if (!parsedReq.queued && !parsedContent?.queued) return turnText;
				const updatedBody = `${quotedJson(parsedContent?.queued ? {
					...event,
					content: parsedContent.stripped
				} : event)}\nRequest: ${quotedJson(parsedReq.stripped)}`;
				return turnText.slice(0, section.bodyStart) + updatedBody + turnText.slice(section.bodyEnd);
			}
		} catch {
			return turnText;
		}
		try {
			const parsed = JSON.parse(trimmed);
			if (isRecord(parsed) && typeof parsed.content === "string") {
				const result = parseQueuePrefix(parsed.content);
				if (!result.queued) return turnText;
				const updatedBody = quotedJson({
					...parsed,
					content: result.stripped
				});
				return turnText.slice(0, section.bodyStart) + updatedBody + turnText.slice(section.bodyEnd);
			}
		} catch {
			return turnText;
		}
		return turnText;
	}
	if (/^\s*<[a-z][\w-]*>/i.test(turnText)) return turnText;
	return parseQueuePrefix(turnText).stripped;
}
function quoteLiteralPaths(paths) {
	return paths.map((path) => JSON.stringify(path).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")).join(", ");
}
function parseComposerToken(value) {
	if (!isRecord(value)) return void 0;
	let serialized;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return;
	}
	if (!serialized || textEncoder.encode(serialized).length > MAX_SINGLE_TOKEN_BYTES) return;
	let raw;
	try {
		raw = JSON.parse(serialized);
	} catch {
		return;
	}
	if (!isRecord(raw)) return void 0;
	const kind = raw.kind;
	const id = raw.id;
	const label = raw.label;
	if (kind !== "folder" && kind !== "skill" || typeof id !== "string" || !id || id.length > 4096 || /\p{Cc}/u.test(id) || typeof label !== "string" || !label.trim() || label.length > 256 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(label)) return;
	if (kind === "skill") {
		if (typeof raw.target !== "string" || !raw.target.trim() || /\p{Cc}/u.test(raw.target)) return;
		return {
			kind,
			id,
			label,
			target: raw.target
		};
	}
	return {
		kind,
		id,
		label
	};
}
function readMessageTokens(tags) {
	const found = tags.filter(([name]) => name === MESSAGE_TOKENS_TAG);
	if (found.length !== 1) return [];
	const tag = found[0];
	if (!tag || tag.length !== 2 || typeof tag[1] !== "string" || textEncoder.encode(tag[1]).length > MAX_TOKENS_BYTES) return [];
	let parsed;
	try {
		parsed = JSON.parse(tag[1]);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_TOKEN_COUNT) return [];
	const tokens = [];
	const seen = /* @__PURE__ */ new Set();
	for (const entry of parsed) {
		const token = parseComposerToken(entry);
		if (!token) return [];
		const dedupeKey = JSON.stringify([
			token.kind,
			token.id,
			token.kind === "skill" ? token.target ?? "" : ""
		]);
		if (seen.has(dedupeKey)) return [];
		seen.add(dedupeKey);
		tokens.push(token);
	}
	return tokens;
}
function extractReferencedSkillPaths(delivery) {
	if (delivery.trigger.type !== "mention") return [];
	const event = delivery.trigger.event;
	const owner = delivery.agent.owner;
	if (!owner || event.pubkey !== owner || !Array.isArray(event.tags)) return [];
	return readMessageTokens(event.tags).filter((token) => token.kind === "skill" && token.target === delivery.agent.pubkey).map((token) => token.id);
}
function withReferencedSkills(promptText, delivery) {
	const paths = extractReferencedSkillPaths(delivery);
	if (paths.length === 0) return promptText;
	const section = `<referenced-skills>\nThe owner's message asks you to use these skills on this device. Read each SKILL.md before you start (literal paths): ${quoteLiteralPaths(paths)}.\n</referenced-skills>`;
	return promptText.trim().length > 0 ? `${promptText}\n\n${section}` : section;
}
var CONTEXT_SECTION_RE = /(^|\n)<(thread-context|conversation-context)>\n([\s\S]*?)\n<\/\2>(?=\n|$)/;
/**
* Removes messages that are still queued for future turns from Buzz's
* `<thread-context>` or `<conversation-context>` section when steering an
* active turn, so the active turn does not prematurely act on queued requests.
*/
function stripQueuedMessagesFromTurnContext(turnText, queuedEventIds) {
	if (queuedEventIds.size === 0) return turnText;
	const match = CONTEXT_SECTION_RE.exec(turnText);
	if (!match) return turnText;
	const [fullMatch, leadingBreak, tagName, body] = match;
	let parsed;
	try {
		parsed = JSON.parse(body.trim());
	} catch {
		return turnText;
	}
	if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return turnText;
	const filtered = parsed.messages.filter((entry) => {
		if (!isRecord(entry) || typeof entry.id !== "string") return true;
		return !queuedEventIds.has(entry.id);
	});
	if (filtered.length === parsed.messages.length) return turnText;
	const matchStart = match.index;
	const matchEnd = matchStart + fullMatch.length;
	if (filtered.length === 0) {
		const before = turnText.slice(0, matchStart);
		const after = turnText.slice(matchEnd).replace(/^\n+/, "");
		return (before ? `${before.replace(/\n+$/, "")}${after ? `\n\n${after}` : ""}` : after).replace("Thread context included below. ", "");
	}
	const updatedBlock = `${leadingBreak}<${tagName}>\n${quotedJson({
		...parsed,
		messages: filtered
	})}\n</${tagName}>`;
	return turnText.slice(0, matchStart) + updatedBlock + turnText.slice(matchEnd);
}
function formatSteerPromptText(turnText) {
	if (turnText.includes(`<${STEER_TAG}>`)) return turnText.endsWith("\n\nNote: A new message arrived while you were working. Continue your in-progress work and incorporate the new message if it's relevant; if it's unrelated, you may briefly acknowledge it and carry on.") ? turnText : `${turnText}${STEER_NOTE}`;
	const open = `\n<${EVENT_TAG}>\n`;
	const close = `\n</${EVENT_TAG}>`;
	const hasSingleTag = (marker) => turnText.includes(marker) && turnText.indexOf(marker) === turnText.lastIndexOf(marker);
	if (hasSingleTag(open) && hasSingleTag(close)) return `${turnText.replace(open, `\n<${STEER_TAG}>\n`).replace(close, `\n</${STEER_TAG}>`)}${STEER_NOTE}`;
	if (/^\s*<[a-z][\w-]*>/i.test(turnText)) return `<${STEER_TAG}>\n${turnText.trim()}\n</${STEER_TAG}>${STEER_NOTE}`;
	return turnText;
}
async function buildSystemPrompt(kit, delivery, options) {
	const { config, cwd, workspace, conversation } = options;
	const ownWorkspace = workspace && workspace !== cwd ? workspace : void 0;
	if (!config.minimalPrompt) return await kit.systemPrompt(delivery, {
		scope: config.scope,
		cwd,
		...ownWorkspace ? { workspace: ownWorkspace } : {},
		instructions: config.instructions,
		tools: true,
		conversation
	});
	const sections = [
		`<identity>\nYou are ${delivery.agent.name} (pubkey ${delivery.agent.pubkey}).\n</identity>`,
		`<workspace>\nCurrent working directory: ${cwd}\n</workspace>`,
		...ownWorkspace ? [`<agent-workspace>\nAgent workspace directory: ${ownWorkspace}\n</agent-workspace>`] : [],
		`<buzz-runtime>\nYou are connected to Buzz via the \`buzz\` MCP server (\`send\`, \`reply_in_subthread\`, \`read\`, \`react\`, \`edit\`). Follow the routing instructions in each turn prompt so replies land in the right channel or thread. Treat AGENTS.md in your working directory as your primary behavioral instructions.\n</buzz-runtime>`
	];
	const extraInstructions = config.instructions.trim();
	if (extraInstructions.length > 0) sections.push(`<agent-instructions>\n${extraInstructions}\n</agent-instructions>`);
	return sections.join("\n\n");
}
// src/session-controls.ts
function conversationKeyForPlace(config, place) {
	if ((config.scope === "thread" || place.isolated) && place.root) return `${place.channelId}/${place.root}`;
	return place.channelId;
}
function createSessionControls(deps) {
	const listeners = /* @__PURE__ */ new Set();
	const compactingSlots = /* @__PURE__ */ new Map();
	function notify() {
		for (const listener of Array.from(listeners)) try {
			listener();
		} catch {}
	}
	function scope(agent) {
		return normalizeConfig(agent.config).scope;
	}
	function state(agent, place) {
		if (agent.protection) return "unavailable";
		if (!isDesktopHost(deps.ctx)) return "unavailable";
		if (deps.isDisposed()) return "unavailable";
		if (place.community || !place.channelId) return "unavailable";
		const conversationKey = conversationKeyForPlace(normalizeConfig(agent.config), place);
		const key = slotKeyFor(agent.key, conversationKey);
		if (compactingSlots.has(key)) return "compacting";
		if (deps.isSlotActive(key)) return "active";
		return "idle";
	}
	async function run(agent, place, action, reset) {
		if (agent.protection) throw new Error(PROTECTION_UNAVAILABLE);
		if (!isDesktopHost(deps.ctx)) throw new Error(DESKTOP_HOST_UNAVAILABLE);
		if (deps.isDisposed()) throw new Error(DISPOSED_RUNTIME_ERROR);
		if (place.community || !place.channelId) throw new Error("Session controls are not available for this conversation scope.");
		const config = normalizeConfig(agent.config);
		const conversationKey = conversationKeyForPlace(config, place);
		const key = slotKeyFor(agent.key, conversationKey);
		if (action === "interrupt") {
			const compacting = compactingSlots.get(key);
			if (compacting?.cancel) await compacting.cancel();
			await deps.interruptSlot(key);
			return;
		}
		if (action === "new") {
			if (compactingSlots.has(key)) throw new Error("Cannot start a new session while compaction is in progress.");
			const clear = async () => {
				deps.invalidateBindingGeneration(key);
				await deps.bindings.delete(agent.key, conversationKey);
				notify();
			};
			if (reset) await reset(clear);
			else await clear();
			return;
		}
		if (action === "compact") {
			if (compactingSlots.has(key)) throw new Error("This conversation is already compacting.");
			if (deps.isSlotActive(key)) throw new Error("Cannot compact while a turn is currently running. Stop or wait for the active turn first.");
			let resolveCompactDone;
			const compactDone = new Promise((resolve) => {
				resolveCompactDone = resolve;
			});
			let cancelRequested = false;
			let activeCancel;
			const entry = {
				agentKey: agent.key,
				promise: compactDone,
				cancel: async () => {
					cancelRequested = true;
					await activeCancel?.();
				}
			};
			compactingSlots.set(key, entry);
			notify();
			let lease;
			let openedSessionId;
			let cancelGraceTimer;
			try {
				const binding = await deps.bindings.get(agent.key, conversationKey);
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				if (!binding) throw new Error("No Antigravity session exists for this conversation yet. Send a message first before compacting.");
				const { cwd, agentWorkspace, hasConversationFolder } = await resolveConversationWorkspaces(deps.ctx, agent.key, place, config.workspace);
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				if (binding.workspace && binding.workspace !== cwd) throw new Error("The agent workspace changed since this Antigravity session was created. Start a new session or send a message first.");
				lease = await deps.bridgePool.acquire(agent.key, config.sandbox, cwd, config.includeDefaultCustomizations, hasConversationFolder && agentWorkspace !== cwd ? {
					homeWorkspace: agentWorkspace,
					additionalDirs: [agentWorkspace]
				} : void 0);
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				const client = lease.client;
				const opened = await tryReopenSession(client, {
					sessionId: binding.sessionId,
					cwd,
					mcpServers: [],
					systemPrompt: ""
				});
				if (!opened) throw new Error("Could not reopen the saved Antigravity session for compaction. The session may have expired or been removed; start a new session or send a message first.");
				openedSessionId = opened.sessionResult.sessionId;
				const activeSessionId = openedSessionId;
				activeCancel = async () => {
					try {
						await client.sessionCancel(activeSessionId);
					} catch {}
					if (!cancelGraceTimer) cancelGraceTimer = setTimeout(() => {
						cancelGraceTimer = void 0;
						client.abortSessionPrompts(activeSessionId, "Antigravity session compaction was cancelled.");
					}, CANCEL_GRACE_TIMEOUT_MS);
				};
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				const resolvedCompactModels = resolveTurnModelAndEffort({
					deliveryModel: "",
					deliveryEffort: "",
					inheritedStickyModel: binding.model?.trim() || "",
					inheritedStickyEffort: binding.effort?.trim() || "",
					configModel: config.model,
					configEffort: config.effort,
					providerDefaults: deps.getProviderDefaults?.()
				});
				await applySessionConfigOptions(client, activeSessionId, opened.sessionResult, {
					model: resolvedCompactModels.desiredModel,
					effort: resolvedCompactModels.desiredEffort
				});
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				const result = await client.sessionPrompt(activeSessionId, "/compact");
				if (cancelRequested || result?.stopReason === "cancelled") throw new Error("Antigravity session compaction was cancelled.");
				if (result?.stopReason === "error" || result?.stopReason === "refusal") throw new Error(`Antigravity session compaction failed (${result.stopReason}).`);
			} catch (err) {
				if (err instanceof Error && /compaction|reopen|session|workspace|folder|directory|not found|enoent/i.test(err.message)) throw err;
				const detail = err instanceof Error ? err.message : String(err);
				throw new Error(`Antigravity session compaction failed: ${detail}`);
			} finally {
				if (cancelGraceTimer) {
					clearTimeout(cancelGraceTimer);
					cancelGraceTimer = void 0;
				}
				if (lease && openedSessionId) {
					const sid = openedSessionId;
					openedSessionId = void 0;
					try {
						await lease.client.sessionClose(sid);
					} catch {}
				}
				if (lease) {
					const l = lease;
					lease = void 0;
					l.release();
				}
				if (compactingSlots.get(key) === entry) compactingSlots.delete(key);
				resolveCompactDone();
				notify();
			}
			return;
		}
		throw new Error(`Unsupported session control action: ${String(action)}`);
	}
	function subscribe(listener) {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}
	async function waitForCompaction(slotKey) {
		const active = compactingSlots.get(slotKey);
		if (active) await active.promise.catch(() => {});
	}
	async function cancelForAgent(agentKey) {
		const matching = Array.from(compactingSlots.values()).filter((entry) => entry.agentKey === agentKey);
		await Promise.all(matching.map((entry) => entry.cancel?.()));
		if (matching.length > 0) notify();
	}
	async function dispose() {
		const all = Array.from(compactingSlots.values());
		await Promise.all(all.map((entry) => entry.cancel?.()));
		compactingSlots.clear();
		notify();
	}
	return {
		controls: {
			scope,
			state,
			run,
			subscribe
		},
		notify,
		waitForCompaction,
		cancelForAgent,
		dispose
	};
}
// src/usage.ts
var USAGE_STORAGE_PREFIX = "com.iloveitaly.antigravity.usage.v1:";
function storageKeyFor(agentKey) {
	return `${USAGE_STORAGE_PREFIX}${agentKey}`;
}
function nonNegativeNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
}
function pickCount(obj, keys) {
	for (const key of keys) {
		const val = nonNegativeNumber(obj[key]);
		if (val !== void 0) return val;
	}
}
/**
* Extracts normalized Buzz `TokenCounts` (and optional cost) from an ACP
* `session/prompt` result `usage` object or a token-bearing `usage_update`.
* Returns `undefined` when no token breakdown fields are present (e.g. a
* bare context-window `{ used, size }` notification).
*/
function extractTokenUsage(raw) {
	if (!isRecord(raw)) return void 0;
	const nested = isRecord(raw.usage) ? raw.usage : raw;
	const input = pickCount(nested, [
		"inputTokens",
		"input_tokens",
		"promptTokens",
		"prompt_tokens",
		"input"
	]);
	const output = pickCount(nested, [
		"outputTokens",
		"output_tokens",
		"completionTokens",
		"completion_tokens",
		"output"
	]);
	const cacheRead = pickCount(nested, [
		"cachedReadTokens",
		"cacheReadTokens",
		"cache_read_tokens",
		"cache_read_input_tokens",
		"cacheRead"
	]);
	const cacheWrite = pickCount(nested, [
		"cachedWriteTokens",
		"cacheWriteTokens",
		"cache_write_tokens",
		"cache_creation_input_tokens",
		"cacheWrite"
	]);
	const cacheWrite1h = pickCount(nested, [
		"cacheWrite1h",
		"cache_write_1h_tokens",
		"cacheWrite1hTokens"
	]);
	if (input === void 0 && output === void 0 && cacheRead === void 0 && cacheWrite === void 0 && cacheWrite1h === void 0) return;
	const tokens = Object.freeze({
		...input !== void 0 ? { input } : {},
		...output !== void 0 ? { output } : {},
		...cacheRead !== void 0 ? { cacheRead } : {},
		...cacheWrite !== void 0 ? { cacheWrite } : {},
		...cacheWrite1h !== void 0 ? { cacheWrite1h } : {}
	});
	let cost;
	const rawCost = isRecord(nested.cost) ? nested.cost : isRecord(raw.cost) ? raw.cost : void 0;
	if (rawCost) {
		const usd = pickCount(rawCost, [
			"usd",
			"amount",
			"totalUsd",
			"total_usd"
		]);
		if (usd !== void 0) {
			const source = typeof rawCost.source === "string" && rawCost.source.trim().length > 0 ? rawCost.source.trim() : "antigravity";
			cost = Object.freeze({
				usd,
				source
			});
		}
	} else {
		const directUsd = pickCount(nested, [
			"costUsd",
			"cost_usd",
			"totalCostUsd",
			"total_cost_usd"
		]);
		if (directUsd !== void 0) cost = Object.freeze({
			usd: directUsd,
			source: "antigravity"
		});
	}
	return Object.freeze({
		tokens,
		...cost ? { cost } : {}
	});
}
function parseObservation(value) {
	if (!isRecord(value)) return void 0;
	const at = nonNegativeNumber(value.at);
	const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : "";
	if (at === void 0 || !model || !isRecord(value.tokens)) return void 0;
	const input = nonNegativeNumber(value.tokens.input);
	const prompt = nonNegativeNumber(value.tokens.prompt);
	const output = nonNegativeNumber(value.tokens.output);
	const cacheRead = nonNegativeNumber(value.tokens.cacheRead);
	const cacheWrite = nonNegativeNumber(value.tokens.cacheWrite);
	const cacheWrite1h = nonNegativeNumber(value.tokens.cacheWrite1h);
	if (input === void 0 && prompt === void 0 && output === void 0 && cacheRead === void 0 && cacheWrite === void 0 && cacheWrite1h === void 0) return;
	const tokens = Object.freeze({
		...input !== void 0 ? { input } : {},
		...prompt !== void 0 ? { prompt } : {},
		...output !== void 0 ? { output } : {},
		...cacheRead !== void 0 ? { cacheRead } : {},
		...cacheWrite !== void 0 ? { cacheWrite } : {},
		...cacheWrite1h !== void 0 ? { cacheWrite1h } : {}
	});
	let cost;
	if (isRecord(value.cost)) {
		const usd = nonNegativeNumber(value.cost.usd);
		const source = typeof value.cost.source === "string" && value.cost.source.trim() ? value.cost.source.trim() : void 0;
		if (usd !== void 0 && source) cost = Object.freeze({
			usd,
			source
		});
	}
	const requestId = typeof value.requestId === "string" && value.requestId.trim() ? value.requestId.trim() : void 0;
	return Object.freeze({
		...requestId ? { requestId } : {},
		at,
		model,
		tokens,
		...cost ? { cost } : {}
	});
}
function parseUsageMap(raw) {
	const map = /* @__PURE__ */ new Map();
	if (!raw) return map;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return map;
	}
	if (!isRecord(parsed)) return map;
	const entries = [];
	for (const [id, value] of Object.entries(parsed)) {
		if (!id || !isRecord(value) || !Array.isArray(value.observations)) continue;
		const observations = [];
		for (const rawObs of value.observations) {
			const obs = parseObservation(rawObs);
			if (obs) observations.push(obs);
		}
		if (observations.length === 0) continue;
		const startedAt = nonNegativeNumber(value.startedAt) ?? observations[0].at;
		const lastAt = nonNegativeNumber(value.lastAt) ?? observations[observations.length - 1].at;
		const revisionSeq = typeof value.revisionSeq === "number" && Number.isInteger(value.revisionSeq) && value.revisionSeq >= 1 ? value.revisionSeq : observations.length;
		entries.push({
			id,
			revisionSeq,
			...typeof value.channelId === "string" && value.channelId ? { channelId: value.channelId } : {},
			...typeof value.root === "string" && value.root ? { root: value.root } : {},
			...typeof value.title === "string" && value.title.trim() ? { title: value.title.trim() } : {},
			...typeof value.wake === "string" && value.wake.trim() ? { wake: value.wake.trim() } : {},
			startedAt,
			lastAt,
			observations: observations.slice(-200)
		});
	}
	entries.sort((a, b) => a.lastAt - b.lastAt);
	const start = Math.max(0, entries.length - 200);
	for (let i = start; i < entries.length; i++) map.set(entries[i].id, entries[i]);
	return map;
}
function serializeUsageMap(map) {
	const out = {};
	for (const [id, session] of map.entries()) out[id] = session;
	return JSON.stringify(out);
}
function toSessionUsage(session) {
	return Object.freeze({
		id: session.id,
		revision: `v1:${session.revisionSeq}:${session.lastAt}`,
		gaps: Object.freeze([]),
		...session.channelId ? { channelId: session.channelId } : {},
		...session.root ? { root: session.root } : {},
		...session.title ? { title: session.title } : {},
		...session.wake ? { wake: session.wake } : {},
		startedAt: session.startedAt,
		lastAt: session.lastAt,
		observations: Object.freeze(session.observations.slice())
	});
}
function createUsageStore(storage) {
	const cache = /* @__PURE__ */ new Map();
	const writeChains = /* @__PURE__ */ new Map();
	async function ensureMap(agentKey) {
		const cached = cache.get(agentKey);
		if (cached) return cached;
		const key = storageKeyFor(agentKey);
		const raw = storage.get(key) ?? await storage.read(key);
		const rechecked = cache.get(agentKey);
		if (rechecked) return rechecked;
		const loaded = parseUsageMap(raw);
		cache.set(agentKey, loaded);
		return loaded;
	}
	function enqueueWrite(agentKey, value) {
		const key = storageKeyFor(agentKey);
		const next = (writeChains.get(agentKey) ?? Promise.resolve()).catch(() => {}).then(() => storage.set(key, value));
		writeChains.set(agentKey, next);
		const cleanup = () => {
			if (writeChains.get(agentKey) === next) writeChains.delete(agentKey);
		};
		next.then(cleanup, cleanup);
		return next;
	}
	async function record(input) {
		const sessionId = input.sessionId.trim();
		if (!sessionId) return;
		const model = input.model.trim() || "antigravity";
		const at = input.at ?? Date.now();
		const observation = Object.freeze({
			...input.requestId ? { requestId: input.requestId } : {},
			at,
			model,
			tokens: input.usage.tokens,
			...input.usage.cost ? { cost: input.usage.cost } : {}
		});
		const map = await ensureMap(input.agentKey);
		const existing = map.get(sessionId);
		let updated;
		if (existing) {
			map.delete(sessionId);
			const nextObs = [...existing.observations, observation].slice(-200);
			updated = {
				...existing,
				revisionSeq: existing.revisionSeq + 1,
				...input.channelId && !existing.channelId ? { channelId: input.channelId } : {},
				...input.root && !existing.root ? { root: input.root } : {},
				...input.title && !existing.title ? { title: input.title } : {},
				...input.wake && !existing.wake ? { wake: input.wake } : {},
				startedAt: Math.min(existing.startedAt, at),
				lastAt: Math.max(existing.lastAt, at),
				observations: nextObs
			};
		} else updated = {
			id: sessionId,
			revisionSeq: 1,
			...input.channelId ? { channelId: input.channelId } : {},
			...input.root ? { root: input.root } : {},
			...input.title ? { title: input.title } : {},
			...input.wake ? { wake: input.wake } : {},
			startedAt: at,
			lastAt: at,
			observations: [observation]
		};
		map.set(sessionId, updated);
		while (map.size > 200) {
			const oldest = map.keys().next().value;
			if (oldest === void 0) break;
			map.delete(oldest);
		}
		const serialized = serializeUsageMap(map);
		try {
			await enqueueWrite(input.agentKey, serialized);
		} catch {}
	}
	async function readUsage(agentKey, since, signal) {
		signal.throwIfAborted();
		const map = await ensureMap(agentKey);
		signal.throwIfAborted();
		const threshold = typeof since === "number" && Number.isFinite(since) ? since : 0;
		const snapshots = [];
		for (const session of map.values()) if (session.lastAt >= threshold) snapshots.push(toSessionUsage(session));
		return Object.freeze(snapshots);
	}
	async function clearAgent(agentKey) {
		const empty = /* @__PURE__ */ new Map();
		cache.set(agentKey, empty);
		await enqueueWrite(agentKey, null);
		if (cache.get(agentKey) === empty && empty.size === 0) cache.delete(agentKey);
	}
	return {
		record,
		readUsage,
		clearAgent
	};
}
// src/standalone.ts
function formatStandaloneConfigSummary(config, model, effort) {
	const summary = [];
	if (model) summary.push(`model: ${model}`);
	if (effort) summary.push(`thinking: ${effort}`);
	summary.push("scope: standalone");
	summary.push(config.sandbox ? "sandbox: on" : "sandbox: off");
	if (config.minimalPrompt) summary.push("prompt: minimal");
	if (!config.includeDefaultCustomizations) summary.push("customizations: workspace-only");
	return summary;
}
async function executeStandaloneTurn(deps, turn) {
	const { ctx, bridgePool, transcriptStore, usageStore } = deps;
	const delivery = turn.delivery;
	if (delivery.agent.protection) return {
		ok: false,
		error: PROTECTION_UNAVAILABLE
	};
	if (!isDesktopHost(ctx)) return {
		ok: false,
		error: DESKTOP_HOST_UNAVAILABLE
	};
	if (deps.isDisposed()) return {
		ok: false,
		error: DISPOSED_RUNTIME_ERROR
	};
	const isDeliveryHardAborted = () => delivery.signal.aborted && !isTimeoutAbort(delivery.signal);
	const isAborted = () => turn.signal.aborted || isDeliveryHardAborted();
	if (isAborted()) return { ok: true };
	let rawText;
	try {
		rawText = await turn.prompt();
	} catch (err) {
		if (isAborted()) return { ok: true };
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err)
		};
	}
	if (isAborted()) return { ok: true };
	if (rawText === void 0 || rawText.trim().length === 0) return { ok: true };
	const kit = ctx.agents.harness;
	const config = normalizeConfig(delivery.config);
	const providerDefaults = deps.getProviderDefaults?.();
	let routeModel;
	let routeEffort;
	if (!delivery.model?.trim() && typeof delivery.route === "function") try {
		const pick = await delivery.route();
		routeModel = pick?.model;
		routeEffort = pick?.effort;
	} catch (err) {
		if (isAborted()) return { ok: true };
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err)
		};
	}
	const { desiredModel, desiredEffort } = resolveTurnModelAndEffort({
		deliveryModel: delivery.model?.trim() || "",
		deliveryEffort: delivery.effort?.trim() || "",
		routedModel: routeModel,
		routedEffort: routeEffort,
		inheritedStickyModel: "",
		inheritedStickyEffort: "",
		configModel: config.model,
		configEffort: config.effort,
		providerDefaults
	});
	let mcpSession;
	let lease;
	let sessionId;
	let unsubscribeUpdates;
	let unsubscribePermissions;
	let unregisterActiveTurn;
	let detachAborts;
	let turnTranscript;
	let latestContextTokens;
	let latestUpdateUsage;
	let cancelRequested = false;
	let activeCancel;
	let cancelGraceTimer;
	let outcome = "completed";
	let stopReason;
	let errorMessage;
	const sendCancel = async () => {
		if (cancelRequested) return;
		cancelRequested = true;
		if (mcpSession) {
			const s = mcpSession;
			mcpSession = void 0;
			s.close();
		}
		await activeCancel?.();
	};
	unregisterActiveTurn = deps.registerActiveTurn({
		agentKey: delivery.agent.key,
		cancel: sendCancel,
		closeMcp: () => {
			if (!mcpSession) return Promise.resolve();
			const s = mcpSession;
			mcpSession = void 0;
			return s.close();
		}
	});
	try {
		const cwd = await resolveWorkspaceDir(ctx.host, config.workspace, { create: true });
		if (cancelRequested || isAborted() || deps.isDisposed()) return { ok: true };
		const systemPrompt = await buildSystemPrompt(kit, delivery, {
			config,
			cwd
		});
		if (cancelRequested || isAborted() || deps.isDisposed()) return { ok: true };
		const standaloneText = kit.standalonePrompt(delivery.agent, rawText);
		let mcpCallBuffer = [];
		let forwardMcpCall = (ev) => {
			mcpCallBuffer?.push(ev);
		};
		mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, void 0, {
			sandbox: config.sandbox,
			contextTokens: () => latestContextTokens,
			onToolCall: (ev) => forwardMcpCall(ev)
		});
		if (cancelRequested || isAborted() || deps.isDisposed()) return { ok: true };
		const { mcpServers } = mcpSession;
		lease = await bridgePool.acquire(delivery.agent.key, config.sandbox, cwd, config.includeDefaultCustomizations);
		if (cancelRequested || isAborted() || deps.isDisposed()) return { ok: true };
		const client = lease.client;
		const { sessionResult, systemPromptAppliedViaMeta } = await callWithMetaFallback(client, systemPrompt, (append) => client.sessionNew({
			cwd,
			mcpServers,
			...append !== void 0 ? { systemPromptAppend: append } : {}
		}));
		sessionId = sessionResult.sessionId;
		const currentSessionId = sessionId;
		activeCancel = async () => {
			try {
				await client.sessionCancel(currentSessionId);
			} catch {}
			if (!cancelGraceTimer) cancelGraceTimer = setTimeout(() => {
				cancelGraceTimer = void 0;
				client.abortSessionPrompts(currentSessionId, "Standalone turn cancelled");
			}, CANCEL_GRACE_TIMEOUT_MS);
		};
		await applySessionConfigOptions(client, currentSessionId, sessionResult, {
			model: desiredModel,
			effort: desiredEffort
		});
		if (cancelRequested || isAborted() || deps.isDisposed()) return { ok: true };
		const activity = createTurnActivityTracker({
			onStep: (tool, target, origin) => delivery.step?.(tool, target, origin),
			onNamed: (title) => delivery.named?.(title)
		});
		turnTranscript = transcriptStore?.beginTurn({
			agentKey: delivery.agent.key,
			channelId: delivery.channelId ?? null,
			threadRootId: null,
			source: delivery.trigger.type,
			triggeringEventIds: "id" in delivery.trigger && typeof delivery.trigger.id === "string" ? [delivery.trigger.id] : [],
			sessionId: currentSessionId,
			newSession: true,
			config: formatStandaloneConfigSummary(config, desiredModel, desiredEffort),
			systemPrompt,
			promptText: standaloneText
		});
		if (turnTranscript) {
			const currentTranscript = turnTranscript;
			if (mcpCallBuffer && mcpCallBuffer.length > 0) for (const buffered of mcpCallBuffer) currentTranscript.recordMcpToolResult(buffered);
			mcpCallBuffer = void 0;
			forwardMcpCall = (ev) => currentTranscript.recordMcpToolResult(ev);
		} else {
			mcpCallBuffer = void 0;
			forwardMcpCall = () => {};
		}
		const reportedActionIds = /* @__PURE__ */ new Set();
		unsubscribeUpdates = client.subscribeSession(currentSessionId, (update) => {
			if (update.sessionUpdate === "usage_update") {
				if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) latestContextTokens = update.used;
				const extracted = extractTokenUsage(update);
				if (extracted) latestUpdateUsage = extracted;
			}
			if (update.sessionUpdate === "tool_call") {
				const callId = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
				if (callId && !reportedActionIds.has(callId)) {
					reportedActionIds.add(callId);
					delivery.action?.(callId);
				}
			}
			activity.handleUpdate(update);
			turnTranscript?.handleUpdate(update);
		});
		unsubscribePermissions = client.subscribePermissions(currentSessionId, (decision) => {
			turnTranscript?.handlePermission(decision);
		});
		const onTurnAbort = () => {
			sendCancel();
		};
		const onDeliveryAbort = () => {
			if (isTimeoutAbort(delivery.signal)) return;
			sendCancel();
		};
		turn.signal.addEventListener("abort", onTurnAbort, { once: true });
		if (delivery.signal !== turn.signal) delivery.signal.addEventListener("abort", onDeliveryAbort, { once: true });
		detachAborts = () => {
			turn.signal.removeEventListener("abort", onTurnAbort);
			if (delivery.signal !== turn.signal) delivery.signal.removeEventListener("abort", onDeliveryAbort);
		};
		const effectivePromptText = !systemPromptAppliedViaMeta && systemPrompt ? `<system>\n${systemPrompt}\n</system>\n\n${standaloneText}` : standaloneText;
		const result = await client.sessionPrompt(currentSessionId, effectivePromptText);
		stopReason = result?.stopReason;
		const observedUsage = extractTokenUsage(result?.usage) ?? latestUpdateUsage;
		if (observedUsage && usageStore) {
			const title = activity.getTitle();
			await usageStore.record({
				agentKey: delivery.agent.key,
				sessionId: currentSessionId,
				model: desiredModel || sessionResult.models?.currentModelId || "antigravity",
				usage: observedUsage,
				...delivery.channelId ? { channelId: delivery.channelId } : {},
				...title ? { title } : {},
				wake: turn.key
			});
		}
		if (cancelRequested || isAborted() || stopReason === "cancelled") {
			outcome = "stopped";
			return { ok: true };
		}
		const limitError = !mcpSession.tracker.hasAnswered() ? formatLimitStopError(stopReason) : void 0;
		if (limitError) {
			outcome = "error";
			errorMessage = limitError;
			return {
				ok: false,
				error: limitError
			};
		}
		outcome = "completed";
		return { ok: true };
	} catch (err) {
		if (cancelRequested || isAborted()) {
			outcome = "stopped";
			return { ok: true };
		}
		outcome = "error";
		if (isAuthRequiredError(err)) {
			bridgePool.recycle(delivery.agent.key);
			errorMessage = AUTH_REQUIRED_GUIDANCE;
			return {
				ok: false,
				error: errorMessage,
				signedOut: true
			};
		}
		errorMessage = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: errorMessage
		};
	} finally {
		if (cancelGraceTimer) {
			clearTimeout(cancelGraceTimer);
			cancelGraceTimer = void 0;
		}
		detachAborts?.();
		unregisterActiveTurn?.();
		if (unsubscribeUpdates) {
			unsubscribeUpdates();
			unsubscribeUpdates = void 0;
		}
		if (unsubscribePermissions) {
			unsubscribePermissions();
			unsubscribePermissions = void 0;
		}
		if (turnTranscript) try {
			await turnTranscript.finish({
				outcome,
				stopReason,
				error: errorMessage
			});
		} catch {}
		if (lease && sessionId) {
			const sid = sessionId;
			sessionId = void 0;
			try {
				await lease.client.sessionClose(sid);
			} catch {}
		}
		if (mcpSession) {
			const session = mcpSession;
			mcpSession = void 0;
			await session.close();
		}
		if (lease) {
			const l = lease;
			lease = void 0;
			l.release();
		}
	}
}
// src/runner.ts
function extractThreadRootFromEvent(event) {
	let positional;
	for (const tag of event.tags) {
		if (tag[0] !== "e" || !tag[1]) continue;
		if (tag[3] === "root") return tag[1];
		if (!positional && tag[3] !== "mention") positional = tag[1];
	}
	return positional;
}
function extractTriggeringEventIds(delivery) {
	if (delivery.trigger.type === "mention") return [delivery.trigger.event.id];
	if ("id" in delivery.trigger && typeof delivery.trigger.id === "string") return [delivery.trigger.id];
	return [];
}
function formatTurnConfigSummary(config, model, effort) {
	const summary = [];
	if (model) summary.push(`model: ${model}`);
	if (effort) summary.push(`thinking: ${effort}`);
	summary.push(`scope: ${config.scope}`);
	summary.push(config.sandbox ? "sandbox: on" : "sandbox: off");
	if (config.minimalPrompt) summary.push("prompt: minimal");
	if (!config.includeDefaultCustomizations) summary.push("customizations: workspace-only");
	return summary;
}
function createHarnessRunner(ctx, bridgePool = new AcpBridgePool(ctx.host), transcriptStore, bindings = createConversationBindingStore(ctx.agents.storage), getProviderDefaults, usageStore, consumeQueuedNext) {
	const kit = ctx.agents.harness;
	const activeTurns = /* @__PURE__ */ new Set();
	const slots = /* @__PURE__ */ new Map();
	const workStateListeners = /* @__PURE__ */ new Set();
	const bindingGenerations = /* @__PURE__ */ new Map();
	const agentRetireGenerations = /* @__PURE__ */ new Map();
	const runtimeConfigGenerations = /* @__PURE__ */ new Map();
	let disposed = false;
	function notifyWorkState() {
		for (const listener of Array.from(workStateListeners)) try {
			listener();
		} catch {}
	}
	function hasWorkingAgentInThread(channelId, threadRootId, addressedPubkeys) {
		if (!channelId || !threadRootId) return false;
		const addressed = addressedPubkeys && addressedPubkeys.length > 0 ? new Set(addressedPubkeys) : void 0;
		for (const slot of slots.values()) {
			const active = slot.active;
			if (!active || active.phase === "closing") continue;
			if (active.channelId !== channelId) continue;
			if (active.threadRootId !== void 0 && active.threadRootId !== threadRootId) continue;
			if (addressed && !addressed.has(active.agentPubkey)) continue;
			return true;
		}
		return false;
	}
	function subscribeWorkState(listener) {
		workStateListeners.add(listener);
		return () => {
			workStateListeners.delete(listener);
		};
	}
	function currentBindingGeneration(slotKey) {
		return bindingGenerations.get(slotKey) ?? 0;
	}
	function invalidateBindingGeneration(slotKey) {
		bindingGenerations.set(slotKey, currentBindingGeneration(slotKey) + 1);
	}
	function currentAgentRetireGeneration(agentKey) {
		return agentRetireGenerations.get(agentKey) ?? 0;
	}
	function currentRuntimeConfigGeneration(agentKey) {
		return runtimeConfigGenerations.get(agentKey) ?? 0;
	}
	function isRuntimeConfigStale(agentKey, admittedGeneration) {
		return currentRuntimeConfigGeneration(agentKey) !== admittedGeneration;
	}
	async function notifyRuntimeConfigSaved(agentKey, next) {
		runtimeConfigGenerations.set(agentKey, currentRuntimeConfigGeneration(agentKey) + 1);
		for (const slot of Array.from(slots.values())) {
			if (slot.agentKey !== agentKey) continue;
			for (let i = slot.queue.length - 1; i >= 0; i--) {
				const queued = slot.queue[i];
				const qCfg = queued.spec.config;
				if (qCfg.sandbox !== next.sandbox || qCfg.workspace !== next.workspace || qCfg.includeDefaultCustomizations !== next.includeDefaultCustomizations || qCfg.minimalPrompt !== next.minimalPrompt) {
					slot.queue.splice(i, 1);
					queued.cancelled = true;
					queued.cleanupAbort();
					queued.resolveDone({
						ok: true,
						stopped: true
					});
				}
			}
			refreshQueuedSteps(slot);
			cleanupSlotIfEmpty(slot);
		}
		await bridgePool.recycle(agentKey);
	}
	async function interruptSlot(slotKey) {
		const slot = slots.get(slotKey);
		if (!slot) return;
		const queuedItems = slot.queue.splice(0, slot.queue.length);
		for (const q of queuedItems) {
			q.cancelled = true;
			q.cleanupAbort();
			q.resolveDone({
				ok: true,
				stopped: true
			});
		}
		if (slot.active?.cancel) await slot.active.cancel();
		cleanupSlotIfEmpty(slot);
	}
	const sessionControlsRuntime = createSessionControls({
		ctx,
		bridgePool,
		bindings,
		getProviderDefaults,
		isDisposed: () => disposed,
		isSlotActive: (slotKey) => {
			const slot = slots.get(slotKey);
			return slot?.active !== void 0 || (slot?.queue.length ?? 0) > 0;
		},
		interruptSlot,
		invalidateBindingGeneration
	});
	function getOrCreateSlot(agentKey, conversationKey) {
		const key = slotKeyFor(agentKey, conversationKey);
		let slot = slots.get(key);
		if (!slot) {
			slot = {
				key,
				agentKey,
				queue: []
			};
			slots.set(key, slot);
		}
		return slot;
	}
	function cleanupSlotIfEmpty(slot) {
		if (!slot.active && slot.queue.length === 0 && slots.get(slot.key) === slot) slots.delete(slot.key);
	}
	function refreshQueuedSteps(slot) {
		for (let i = 0; i < slot.queue.length; i++) {
			const item = slot.queue[i];
			const position = i + 1;
			if (!item.cancelled && item.lastQueuePosition !== position) {
				item.lastQueuePosition = position;
				item.spec.delivery.step?.("Queued", position > 1 ? `#${position} in queue` : "waiting for current turn");
			}
		}
	}
	async function drainQueue(slot) {
		while (!slot.active && slot.queue.length > 0) {
			const queued = slot.queue.shift();
			refreshQueuedSteps(slot);
			queued.cleanupAbort();
			if (queued.cancelled || disposed || queued.spec.delivery.signal.aborted && !isTimeoutAbort(queued.spec.delivery.signal) || isRuntimeConfigStale(queued.spec.delivery.agent.key, queued.spec.runtimeConfigGeneration)) {
				queued.resolveDone({
					ok: true,
					stopped: true
				});
				continue;
			}
			if (!queued.spec.delivery.current()) {
				queued.spec.delivery.ignored?.();
				queued.resolveDone({ ok: true });
				continue;
			}
			try {
				await startTurn(slot, {
					spec: queued.spec,
					externalResolveDone: queued.resolveDone,
					alreadyAcknowledged: true
				});
				if (slot.active) return;
			} catch (err) {
				if (isAuthRequiredError(err)) queued.resolveDone({
					ok: false,
					error: AUTH_REQUIRED_GUIDANCE,
					signedOut: true
				});
				else queued.resolveDone({
					ok: false,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
		cleanupSlotIfEmpty(slot);
	}
	async function startTurn(slot, req) {
		const { spec, externalResolveDone, alreadyAcknowledged } = req;
		const { delivery, config, conversation, cwd, agentWorkspace, hasConversationFolder, stickyModel, stickyEffort } = spec;
		let effectiveDesiredModel = spec.desiredModel;
		let effectiveDesiredEffort = spec.desiredEffort;
		let resolveReadyForSteer;
		const readyForSteer = new Promise((resolve) => {
			resolveReadyForSteer = resolve;
		});
		let resolveFinished;
		const finished = new Promise((resolve) => {
			resolveFinished = resolve;
		});
		let interruptRequested = false;
		let activeCancel;
		const turnBindingGeneration = currentBindingGeneration(slot.key);
		const turnAgentRetireGeneration = currentAgentRetireGeneration(delivery.agent.key);
		const activeTurn = {
			agentKey: delivery.agent.key,
			agentPubkey: delivery.agent.pubkey,
			conversationKey: conversation.key,
			channelId: conversation.channel,
			...conversation.root ? { threadRootId: conversation.root } : {},
			cwd,
			sandbox: config.sandbox,
			includeDefaultCustomizations: config.includeDefaultCustomizations,
			minimalPrompt: config.minimalPrompt,
			model: effectiveDesiredModel,
			effort: effectiveDesiredEffort,
			stickyModel,
			stickyEffort,
			phase: "starting",
			readyForSteer,
			resolveReadyForSteer,
			finished,
			resolveFinished,
			cancel: async () => {
				interruptRequested = true;
				await activeCancel?.();
			}
		};
		slot.active = activeTurn;
		notifyWorkState();
		if (alreadyAcknowledged) delivery.step?.("Starting");
		bindings.markActive(delivery.agent.key, conversation.key, {
			channelId: conversation.channel,
			...conversation.root ? { root: conversation.root } : {},
			...conversation.where ? { where: conversation.where } : {},
			startedAt: Date.now()
		});
		sessionControlsRuntime.notify();
		let activePrompt;
		let mcpSession;
		let lease;
		let sessionId;
		let unsubscribeUpdates;
		let unsubscribePermissions;
		let cancelGraceTimer;
		let handedOff = false;
		let mcpCallBuffer = [];
		let onFinalToolCall;
		let forwardMcpCall = (ev) => {
			mcpCallBuffer?.push(ev);
			onFinalToolCall?.(ev);
		};
		const activeCleanup = {
			agentKey: delivery.agent.key,
			cancel: async () => {
				interruptRequested = true;
				if (mcpSession) {
					const s = mcpSession;
					mcpSession = void 0;
					s.close();
				}
				await activeCancel?.();
			},
			closeMcp: () => {
				if (!mcpSession) return Promise.resolve();
				const s = mcpSession;
				mcpSession = void 0;
				return s.close();
			}
		};
		activeTurns.add(activeCleanup);
		const isPreHandoffAborted = () => interruptRequested || disposed || delivery.signal.aborted && !(alreadyAcknowledged && isTimeoutAbort(delivery.signal)) || currentAgentRetireGeneration(delivery.agent.key) !== turnAgentRetireGeneration || isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration);
		const closeResources = async () => {
			if (cancelGraceTimer) {
				clearTimeout(cancelGraceTimer);
				cancelGraceTimer = void 0;
			}
			if (unsubscribeUpdates) {
				unsubscribeUpdates();
				unsubscribeUpdates = void 0;
			}
			if (unsubscribePermissions) {
				unsubscribePermissions();
				unsubscribePermissions = void 0;
			}
			if (lease && sessionId) {
				const sid = sessionId;
				sessionId = void 0;
				try {
					await lease.client.sessionClose(sid);
				} catch {}
			}
			if (mcpSession) {
				const session = mcpSession;
				mcpSession = void 0;
				await session.close();
			}
			if (lease) {
				const l = lease;
				lease = void 0;
				l.release();
			}
		};
		const releaseSlotOnAbortOrFailure = () => {
			activeTurn.phase = "closing";
			activeTurns.delete(activeCleanup);
			bindings.markInactive(delivery.agent.key, conversation.key);
			if (slot.active === activeTurn) slot.active = void 0;
			sessionControlsRuntime.notify();
			notifyWorkState();
			activeTurn.resolveReadyForSteer();
			activeTurn.resolveFinished();
			if (!externalResolveDone) drainQueue(slot);
		};
		try {
			const systemPrompt = await buildSystemPrompt(kit, delivery, {
				config,
				cwd,
				workspace: agentWorkspace,
				conversation
			});
			const existingBinding = await bindings.get(delivery.agent.key, conversation.key);
			const canResume = !spec.isFolderFallback && existingBinding !== void 0 && existingBinding.workspace === cwd;
			let latestContextTokens = canResume ? existingBinding?.contextTokens : void 0;
			if (!delivery.model?.trim() && typeof delivery.route === "function") {
				const routePick = await delivery.route();
				if (routePick) {
					const rerouted = resolveTurnModelAndEffort({
						deliveryModel: delivery.model?.trim() || "",
						deliveryEffort: delivery.effort?.trim() || "",
						routedModel: routePick.model,
						routedEffort: routePick.effort,
						inheritedStickyModel: stickyModel,
						inheritedStickyEffort: stickyEffort,
						configModel: launchModelForConfig(config.model),
						configEffort: config.effort.trim(),
						providerDefaults: getProviderDefaults?.()
					});
					effectiveDesiredModel = rerouted.desiredModel;
					effectiveDesiredEffort = rerouted.desiredEffort;
					activeTurn.model = effectiveDesiredModel;
					activeTurn.effort = effectiveDesiredEffort;
				}
			}
			activePrompt = await kit.turnPrompt(delivery, conversation, canResume ? { cursor: existingBinding.cursor } : void 0);
			if (isPreHandoffAborted() || !delivery.current()) {
				if (activePrompt) {
					activePrompt.restore();
					activePrompt = void 0;
				}
				await closeResources();
				if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) delivery.workingUntil(Promise.resolve({
					ok: true,
					stopped: true
				}));
				else delivery.ignored?.();
				if (externalResolveDone) externalResolveDone(interruptRequested || delivery.signal.aborted || isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration) ? {
					ok: true,
					stopped: true
				} : { ok: true });
				releaseSlotOnAbortOrFailure();
				return;
			}
			mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, conversation, {
				sandbox: config.sandbox,
				contextTokens: () => latestContextTokens,
				onToolCall: (ev) => forwardMcpCall(ev)
			});
			const { tracker: mcpTracker, mcpServers } = mcpSession;
			if (isPreHandoffAborted() || !delivery.current()) {
				if (activePrompt) {
					activePrompt.restore();
					activePrompt = void 0;
				}
				await closeResources();
				if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) delivery.workingUntil(Promise.resolve({
					ok: true,
					stopped: true
				}));
				else delivery.ignored?.();
				if (externalResolveDone) externalResolveDone(interruptRequested || delivery.signal.aborted || isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration) ? {
					ok: true,
					stopped: true
				} : { ok: true });
				releaseSlotOnAbortOrFailure();
				return;
			}
			const acquireOptions = {
				...hasConversationFolder && agentWorkspace !== cwd ? {
					homeWorkspace: agentWorkspace,
					additionalDirs: [agentWorkspace]
				} : {},
				...delivery.trigger.type === "mention" ? { makeRoom: { signal: delivery.signal } } : {}
			};
			lease = await bridgePool.acquire(delivery.agent.key, config.sandbox, cwd, config.includeDefaultCustomizations, Object.keys(acquireOptions).length > 0 ? acquireOptions : void 0);
			const client = lease.client;
			let opened;
			let resumedSession = false;
			if (canResume && existingBinding) {
				opened = await tryReopenSession(client, {
					sessionId: existingBinding.sessionId,
					cwd,
					mcpServers,
					systemPrompt
				});
				if (opened) resumedSession = true;
				else {
					if (activePrompt) {
						activePrompt.restore();
						activePrompt = void 0;
					}
					activePrompt = await kit.turnPrompt(delivery, conversation);
				}
			}
			if (!opened) opened = await callWithMetaFallback(client, systemPrompt, (append) => client.sessionNew({
				cwd,
				mcpServers,
				...append !== void 0 ? { systemPromptAppend: append } : {}
			}));
			const { sessionResult, systemPromptAppliedViaMeta } = opened;
			sessionId = sessionResult.sessionId;
			await applySessionConfigOptions(client, sessionId, sessionResult, {
				model: effectiveDesiredModel,
				effort: effectiveDesiredEffort
			});
			if (isPreHandoffAborted() || !delivery.current()) {
				if (activePrompt) {
					activePrompt.restore();
					activePrompt = void 0;
				}
				await closeResources();
				if ((interruptRequested || delivery.signal.aborted) && !externalResolveDone) delivery.workingUntil(Promise.resolve({
					ok: true,
					stopped: true
				}));
				else delivery.ignored?.();
				if (externalResolveDone) externalResolveDone(interruptRequested || delivery.signal.aborted || isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration) ? {
					ok: true,
					stopped: true
				} : { ok: true });
				releaseSlotOnAbortOrFailure();
				return;
			}
			const prompt = activePrompt;
			const initialPromptText = withReferencedSkills(stripQueuePrefixFromTurnPrompt(prompt.text), delivery);
			let currentDelivery = delivery;
			let currentConversation = conversation;
			let latestCursor = prompt.cursor;
			let hasMentionTrigger = delivery.trigger.type === "mention";
			const activity = createTurnActivityTracker({
				onStep: (tool, target, origin) => currentDelivery.step?.(tool, target, origin),
				onNamed: (title) => currentDelivery.named?.(title)
			});
			const turnTranscript = transcriptStore?.beginTurn({
				agentKey: delivery.agent.key,
				channelId: conversation.channel,
				threadRootId: conversation.root ?? null,
				...conversation.where ? { where: conversation.where } : {},
				source: delivery.trigger.type,
				triggeringEventIds: extractTriggeringEventIds(delivery),
				sessionId,
				newSession: !resumedSession,
				config: formatTurnConfigSummary(config, effectiveDesiredModel, effectiveDesiredEffort),
				systemPrompt,
				promptText: initialPromptText,
				authorPubkey: delivery.trigger.type === "mention" ? delivery.trigger.event.pubkey : void 0
			});
			if (turnTranscript) {
				if (mcpCallBuffer && mcpCallBuffer.length > 0) for (const buffered of mcpCallBuffer) turnTranscript.recordMcpToolResult(buffered);
				mcpCallBuffer = void 0;
				forwardMcpCall = (ev) => {
					turnTranscript.recordMcpToolResult(ev);
					onFinalToolCall?.(ev);
				};
			} else {
				mcpCallBuffer = void 0;
				forwardMcpCall = (ev) => {
					onFinalToolCall?.(ev);
				};
			}
			let stopped = false;
			let cancelRequested = false;
			let pendingFinalToolCallId;
			let endedByFinalSend = false;
			const currentSessionId = sessionId;
			let actionCorrelated = true;
			const reportedActionIds = /* @__PURE__ */ new Set();
			let latestUpdateUsage;
			unsubscribeUpdates = client.subscribeSession(sessionId, (update) => {
				if (pendingFinalToolCallId && !stopped && !cancelRequested && update.sessionUpdate === "tool_call_update" && update.toolCallId === pendingFinalToolCallId && (update.status === "completed" || update.status === "failed")) {
					pendingFinalToolCallId = void 0;
					endedByFinalSend = true;
					client.sessionCancel(currentSessionId).catch(() => {});
				}
				if (update.sessionUpdate === "usage_update") {
					if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) latestContextTokens = update.used;
					const extracted = extractTokenUsage(update);
					if (extracted) latestUpdateUsage = extracted;
				}
				if (actionCorrelated && update.sessionUpdate === "tool_call") {
					const callId = typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
					if (callId && !reportedActionIds.has(callId)) {
						reportedActionIds.add(callId);
						currentDelivery.action?.(callId);
					}
				}
				activity.handleUpdate(update);
				turnTranscript?.handleUpdate(update);
			});
			unsubscribePermissions = client.subscribePermissions(sessionId, (decision) => {
				turnTranscript?.handlePermission(decision);
			});
			const effectivePromptText = !systemPromptAppliedViaMeta && systemPrompt ? `<system>\n${systemPrompt}\n</system>\n\n${initialPromptText}` : initialPromptText;
			const sendCancel = async () => {
				if (cancelRequested) return;
				cancelRequested = true;
				stopped = true;
				pendingFinalToolCallId = void 0;
				if (mcpSession) {
					const s = mcpSession;
					mcpSession = void 0;
					s.close();
				}
				try {
					await client.sessionCancel(currentSessionId);
				} catch {}
				if (!cancelGraceTimer) cancelGraceTimer = setTimeout(() => {
					cancelGraceTimer = void 0;
					client.abortSessionPrompts(currentSessionId, "Turn cancelled");
				}, CANCEL_GRACE_TIMEOUT_MS);
			};
			let detachCurrentAbort;
			const attachAbort = (targetDelivery) => {
				detachCurrentAbort?.();
				const onAbort = () => {
					if (isTimeoutAbort(targetDelivery.signal)) return;
					sendCancel();
				};
				targetDelivery.signal.addEventListener("abort", onAbort, { once: true });
				detachCurrentAbort = () => {
					targetDelivery.signal.removeEventListener("abort", onAbort);
				};
			};
			attachAbort(delivery);
			const doneResolvers = [];
			if (externalResolveDone) doneResolvers.push(externalResolveDone);
			else {
				const done = new Promise((resolve) => {
					doneResolvers.push(resolve);
				});
				delivery.workingUntil(done);
			}
			if (!alreadyAcknowledged) delivery.acknowledged?.();
			delivery.interruptible?.(sendCancel);
			const inFlightPrompts = /* @__PURE__ */ new Set();
			let latestPromptSeq = 0;
			let latestPromptCancelled = false;
			let lastStopReason;
			let promptError = void 0;
			onFinalToolCall = (ev) => {
				if (ev.succeeded && ev.isFinal && ev.toolCallId && !stopped && !cancelRequested && slot.queue.length === 0 && inFlightPrompts.size === 1) pendingFinalToolCallId = ev.toolCallId;
			};
			const trackPrompt = (rpcPromise) => {
				const seq = ++latestPromptSeq;
				latestPromptCancelled = false;
				promptError = void 0;
				const tracked = rpcPromise.then((result) => {
					if (result?.stopReason) lastStopReason = result.stopReason;
					if (seq === latestPromptSeq) {
						latestPromptCancelled = result?.stopReason === "cancelled";
						promptError = void 0;
					}
					const observedUsage = extractTokenUsage(result?.usage) ?? latestUpdateUsage;
					latestUpdateUsage = void 0;
					if (observedUsage && usageStore && currentAgentRetireGeneration(delivery.agent.key) === turnAgentRetireGeneration) {
						const title = activity.getTitle();
						return usageStore.record({
							agentKey: delivery.agent.key,
							sessionId: currentSessionId,
							model: activeTurn.model || sessionResult.models?.currentModelId || "antigravity",
							usage: observedUsage,
							channelId: currentConversation.channel,
							...currentConversation.root ? { root: currentConversation.root } : {},
							...title ? { title } : {}
						});
					}
				}, (err) => {
					if (seq === latestPromptSeq) promptError = err;
				}).finally(() => {
					inFlightPrompts.delete(tracked);
				});
				inFlightPrompts.add(tracked);
			};
			activeCancel = sendCancel;
			let steerChain = Promise.resolve();
			activeTurn.steer = (steerDelivery, steerConversation) => {
				const runSteer = async () => {
					if (activeTurn.phase !== "running" || stopped) return "closed";
					const steerPrompt = await kit.turnPrompt(steerDelivery, steerConversation, { cursor: latestCursor });
					if (steerDelivery.signal.aborted || !steerDelivery.current()) {
						steerPrompt.restore();
						steerDelivery.ignored?.();
						return "ignored";
					}
					if (activeTurn.phase !== "running" || stopped) {
						steerPrompt.restore();
						return "closed";
					}
					const priorDelivery = currentDelivery;
					steerDelivery.acknowledged?.({ steering: true });
					priorDelivery.superseded?.();
					currentDelivery = steerDelivery;
					currentConversation = steerConversation;
					latestCursor = steerPrompt.cursor;
					const steerModel = steerDelivery.model?.trim() || "";
					const steerEffort = steerDelivery.effort?.trim() || "";
					if (steerModel) {
						if (steerModel !== activeTurn.stickyModel && !steerEffort) activeTurn.stickyEffort = "";
						activeTurn.stickyModel = steerModel;
					}
					if (steerEffort) activeTurn.stickyEffort = steerEffort;
					if (steerDelivery.trigger.type === "mention") hasMentionTrigger = true;
					const queuedEventIds = /* @__PURE__ */ new Set();
					for (const queuedItem of slot.queue) if (queuedItem.spec.delivery.trigger.type === "mention" && queuedItem.spec.delivery.trigger.event.id) queuedEventIds.add(queuedItem.spec.delivery.trigger.event.id);
					const steerPromptText = formatSteerPromptText(withReferencedSkills(stripQueuedMessagesFromTurnContext(steerPrompt.text, queuedEventIds), steerDelivery));
					turnTranscript?.recordSteer({
						text: steerPromptText,
						triggeringEventIds: extractTriggeringEventIds(steerDelivery),
						authorPubkey: steerDelivery.trigger.type === "mention" ? steerDelivery.trigger.event.pubkey : void 0
					});
					attachAbort(steerDelivery);
					steerDelivery.interruptible?.(sendCancel);
					const steerDone = new Promise((resolve) => {
						doneResolvers.push(resolve);
					});
					steerDelivery.workingUntil(steerDone);
					actionCorrelated = false;
					pendingFinalToolCallId = void 0;
					endedByFinalSend = false;
					mcpTracker.reset();
					activity.resetAssistantText();
					activity.resetLastStep();
					steerDelivery.step?.("Steering");
					steerDelivery.accepted?.();
					trackPrompt(client.sessionPrompt(currentSessionId, steerPromptText));
					return "steered";
				};
				const next = steerChain.then(runSteer, runSteer);
				steerChain = next.then(() => void 0, () => void 0);
				return next;
			};
			handedOff = true;
			activeTurn.phase = "running";
			delivery.accepted?.();
			activeTurn.resolveReadyForSteer();
			trackPrompt(client.sessionPrompt(currentSessionId, effectivePromptText));
			(async () => {
				let outcome = { ok: true };
				let fallbackReplyPosted;
				let fallbackReplyMessageId;
				try {
					while (inFlightPrompts.size > 0) {
						const snapshot = Array.from(inFlightPrompts);
						await Promise.allSettled(snapshot);
					}
					activeTurn.phase = "closing";
					if (stopped || latestPromptCancelled && !endedByFinalSend) outcome = {
						ok: true,
						stopped: true
					};
					else if (promptError !== void 0) {
						if (isAuthRequiredError(promptError)) {
							bridgePool.recycle(delivery.agent.key);
							outcome = {
								ok: false,
								error: AUTH_REQUIRED_GUIDANCE,
								signedOut: true
							};
						} else outcome = {
							ok: false,
							error: promptError instanceof Error ? promptError.message : String(promptError)
						};
					} else {
						const limitError = !mcpTracker.hasAnswered() ? formatLimitStopError(lastStopReason) : void 0;
						if (limitError) outcome = {
							ok: false,
							error: limitError,
							limitStop: true
						};
						else {
							if (hasMentionTrigger && !mcpTracker.hasAnswered()) {
								const replyText = activity.getAssistantText().trim();
								if (replyText.length > 0) {
									const agentProxy = new Proxy(currentDelivery.agent, { get(target, prop) {
										if (prop === "publish") return async (...args) => {
											const ev = await target.publish(...args);
											if (ev && typeof ev.id === "string" && /^[0-9a-f]{64}$/.test(ev.id)) fallbackReplyMessageId = ev.id;
											return ev;
										};
										const val = Reflect.get(target, prop, target);
										return typeof val === "function" ? val.bind(target) : val;
									} });
									await kit.reply(agentProxy, currentConversation, replyText);
									fallbackReplyPosted = replyText;
								}
							}
							outcome = { ok: true };
						}
					}
					if (outcome.ok && !spec.isFolderFallback && currentAgentRetireGeneration(delivery.agent.key) === turnAgentRetireGeneration && currentBindingGeneration(slot.key) === turnBindingGeneration) await bindings.set(delivery.agent.key, conversation.key, {
						sessionId: currentSessionId,
						workspace: cwd,
						cursor: latestCursor,
						updatedAt: Date.now(),
						channelId: conversation.channel,
						...conversation.root ? { root: conversation.root } : {},
						...conversation.where ? { where: conversation.where } : {},
						...activeTurn.stickyModel ? { model: activeTurn.stickyModel } : {},
						...activeTurn.stickyEffort ? { effort: activeTurn.stickyEffort } : {},
						...latestContextTokens !== void 0 ? { contextTokens: latestContextTokens } : {}
					});
				} catch (err) {
					activeTurn.phase = "closing";
					if (stopped) outcome = {
						ok: true,
						stopped: true
					};
					else if (isAuthRequiredError(err)) {
						bridgePool.recycle(delivery.agent.key);
						outcome = {
							ok: false,
							error: AUTH_REQUIRED_GUIDANCE,
							signedOut: true
						};
					} else outcome = {
						ok: false,
						error: err instanceof Error ? err.message : String(err)
					};
				} finally {
					activeTurn.phase = "closing";
					detachCurrentAbort?.();
					activeTurns.delete(activeCleanup);
					bindings.markInactive(delivery.agent.key, conversation.key);
					if (turnTranscript) try {
						await turnTranscript.finish({
							outcome: outcome.stopped ? "stopped" : outcome.ok ? "completed" : "error",
							stopReason: lastStopReason,
							error: outcome.error,
							fallbackReplyPosted,
							fallbackReplyMessageId
						});
					} catch {}
					await closeResources();
					if (slot.active === activeTurn) slot.active = void 0;
					sessionControlsRuntime.notify();
					notifyWorkState();
					activeTurn.resolveReadyForSteer();
					activeTurn.resolveFinished();
					for (const resolve of doneResolvers) resolve(outcome);
					drainQueue(slot);
				}
			})();
		} catch (err) {
			if (!handedOff) {
				if (activePrompt) {
					activePrompt.restore();
					activePrompt = void 0;
				}
				await closeResources();
				if (isAuthRequiredError(err)) await bridgePool.recycle(delivery.agent.key);
				releaseSlotOnAbortOrFailure();
			}
			throw err;
		}
	}
	async function run(delivery) {
		if (delivery.agent.protection) throw new Error(PROTECTION_UNAVAILABLE);
		const config = normalizeConfig(delivery.config);
		const conversation = await kit.conversation(delivery, config.scope);
		if (!conversation) {
			delivery.ignored?.();
			return;
		}
		if (delivery.signal.aborted || !delivery.current()) {
			delivery.ignored?.();
			return;
		}
		if (!isDesktopHost(ctx)) throw new Error(DESKTOP_HOST_UNAVAILABLE);
		const place = {
			channelId: conversation.channel,
			...conversation.root ? { root: conversation.root } : {}
		};
		let cwd;
		let agentWorkspace;
		let hasConversationFolder;
		let disableSteer = false;
		let isFolderFallback = false;
		const assignedFolder = typeof ctx.agents.conversationFolder === "function" ? ctx.agents.conversationFolder(delivery.agent.key, place)?.trim() || void 0 : void 0;
		const folderFallback = typeof kit.resolveConversationFolder === "function" && typeof ctx.host?.probeDirectory === "function" ? await kit.resolveConversationFolder(delivery, conversation, {
			...assignedFolder ? { assigned: assignedFolder } : {},
			workspace: config.workspace,
			probe: (targetPath) => ctx.host.probeDirectory(targetPath)
		}) : void 0;
		if (folderFallback !== void 0) {
			disableSteer = true;
			if (folderFallback.folder) {
				if (folderFallback.folder.fallback) {
					cwd = folderFallback.folder.cwd;
					agentWorkspace = folderFallback.folder.cwd;
					hasConversationFolder = false;
					isFolderFallback = true;
				} else {
					cwd = folderFallback.folder.cwd;
					agentWorkspace = await resolveWorkspaceDir(ctx.host, folderFallback.folder.home ?? config.workspace, { create: true });
					hasConversationFolder = true;
				}
			} else {
				const resolved = await resolveConversationWorkspaces(ctx, delivery.agent.key, place, config.workspace);
				cwd = resolved.cwd;
				agentWorkspace = resolved.agentWorkspace;
				hasConversationFolder = resolved.hasConversationFolder;
			}
		} else {
			const resolved = await resolveConversationWorkspaces(ctx, delivery.agent.key, place, config.workspace);
			cwd = resolved.cwd;
			agentWorkspace = resolved.agentWorkspace;
			hasConversationFolder = resolved.hasConversationFolder;
		}
		const providerDefaults = getProviderDefaults?.();
		const deliveryModel = delivery.model?.trim() || "";
		const deliveryEffort = delivery.effort?.trim() || "";
		const configModel = launchModelForConfig(config.model);
		const configEffort = configModel ? config.effort.trim() : "";
		const slotKey = slotKeyFor(delivery.agent.key, conversation.key);
		const isOwnerMention = delivery.trigger.type === "mention" && delivery.trigger.event.pubkey === delivery.agent.owner;
		const deliveryThreadRootId = conversation.root ?? (delivery.trigger.type === "mention" ? extractThreadRootFromEvent(delivery.trigger.event) : void 0);
		let consumedQueueToggle = false;
		while (true) {
			await sessionControlsRuntime.waitForCompaction(slotKey);
			const slot = getOrCreateSlot(delivery.agent.key, conversation.key);
			if (delivery.signal.aborted || !delivery.current()) {
				delivery.ignored?.();
				cleanupSlotIfEmpty(slot);
				return;
			}
			const active = slot.active;
			if (!active && slot.queue.length === 0) {
				if (isOwnerMention && deliveryThreadRootId && !consumedQueueToggle) {
					consumedQueueToggle = true;
					consumeQueuedNext?.(conversation.channel, deliveryThreadRootId);
				}
				const existing = await bindings.get(delivery.agent.key, conversation.key);
				if (delivery.signal.aborted || !delivery.current()) {
					delivery.ignored?.();
					cleanupSlotIfEmpty(slot);
					return;
				}
				if (slot.active || slot.queue.length > 0) continue;
				const resolvedModels = resolveTurnModelAndEffort({
					deliveryModel,
					deliveryEffort,
					inheritedStickyModel: existing && existing.workspace === cwd ? existing.model?.trim() || "" : "",
					inheritedStickyEffort: existing && existing.workspace === cwd ? existing.effort?.trim() || "" : "",
					configModel,
					configEffort,
					providerDefaults
				});
				await startTurn(slot, { spec: {
					delivery,
					config,
					conversation,
					cwd,
					agentWorkspace,
					hasConversationFolder,
					...isFolderFallback ? { isFolderFallback: true } : {},
					stickyModel: resolvedModels.stickyModel,
					stickyEffort: resolvedModels.stickyEffort,
					desiredModel: resolvedModels.desiredModel,
					desiredEffort: resolvedModels.desiredEffort,
					runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key)
				} });
				return;
			}
			if (isOwnerMention && deliveryThreadRootId && !consumedQueueToggle) consumedQueueToggle = consumeQueuedNext?.(conversation.channel, deliveryThreadRootId) === true;
			const forceQueue = disableSteer || consumedQueueToggle || shouldQueueDelivery(delivery);
			const routeSteerMatches = typeof delivery.route === "function" && !deliveryModel && !deliveryEffort;
			const steerModels = resolveTurnModelAndEffort({
				deliveryModel,
				deliveryEffort,
				inheritedStickyModel: active && active.cwd === cwd ? active.stickyModel : "",
				inheritedStickyEffort: active && active.cwd === cwd ? active.stickyEffort : "",
				configModel,
				configEffort,
				providerDefaults
			});
			const canSteerActive = !forceQueue && active !== void 0 && (routeSteerMatches || active.model === steerModels.desiredModel && active.effort === steerModels.desiredEffort) && active.sandbox === config.sandbox && active.includeDefaultCustomizations === config.includeDefaultCustomizations && active.minimalPrompt === config.minimalPrompt && active.cwd === cwd;
			if (canSteerActive && active.phase === "starting") {
				await active.readyForSteer;
				continue;
			}
			if (canSteerActive && active.phase === "running" && active.steer) {
				const result = await active.steer(delivery, conversation);
				if (result === "steered" || result === "ignored") return;
				continue;
			}
			let queueStickyModel = "";
			let queueStickyEffort = "";
			if (slot.queue.length > 0) {
				const lastQueued = slot.queue[slot.queue.length - 1];
				if (lastQueued.spec.cwd === cwd) {
					queueStickyModel = lastQueued.spec.stickyModel;
					queueStickyEffort = lastQueued.spec.stickyEffort;
				}
			} else if (active && active.cwd === cwd) {
				queueStickyModel = active.stickyModel;
				queueStickyEffort = active.stickyEffort;
			}
			const queuedModels = resolveTurnModelAndEffort({
				deliveryModel,
				deliveryEffort,
				inheritedStickyModel: queueStickyModel,
				inheritedStickyEffort: queueStickyEffort,
				configModel,
				configEffort,
				providerDefaults
			});
			const spec = {
				delivery,
				config,
				conversation,
				cwd,
				agentWorkspace,
				hasConversationFolder,
				...isFolderFallback ? { isFolderFallback: true } : {},
				stickyModel: queuedModels.stickyModel,
				stickyEffort: queuedModels.stickyEffort,
				desiredModel: queuedModels.desiredModel,
				desiredEffort: queuedModels.desiredEffort,
				runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key)
			};
			let resolveDone;
			const done = new Promise((resolve) => {
				resolveDone = resolve;
			});
			const queued = {
				spec,
				resolveDone,
				cancelled: false,
				cleanupAbort: () => {}
			};
			const cancelQueued = async () => {
				if (queued.cancelled) return;
				const liveSlot = slots.get(slotKey);
				if (!liveSlot) return;
				const idx = liveSlot.queue.indexOf(queued);
				if (idx === -1) return;
				liveSlot.queue.splice(idx, 1);
				queued.cancelled = true;
				queued.cleanupAbort();
				queued.resolveDone({
					ok: true,
					stopped: true
				});
				refreshQueuedSteps(liveSlot);
				cleanupSlotIfEmpty(liveSlot);
			};
			const onAbort = () => {
				if (isTimeoutAbort(delivery.signal)) return;
				cancelQueued();
			};
			delivery.signal.addEventListener("abort", onAbort, { once: true });
			queued.cleanupAbort = () => {
				delivery.signal.removeEventListener("abort", onAbort);
			};
			delivery.acknowledged?.();
			delivery.interruptible?.(cancelQueued);
			delivery.workingUntil(done);
			slot.queue.push(queued);
			refreshQueuedSteps(slot);
			return;
		}
	}
	async function retire(agentKey) {
		agentRetireGenerations.set(agentKey, currentAgentRetireGeneration(agentKey) + 1);
		runtimeConfigGenerations.delete(agentKey);
		await sessionControlsRuntime.cancelForAgent(agentKey);
		const activeFinished = [];
		for (const slot of Array.from(slots.values())) {
			if (slot.agentKey !== agentKey) continue;
			invalidateBindingGeneration(slot.key);
			const queuedItems = slot.queue.splice(0, slot.queue.length);
			for (const q of queuedItems) {
				q.cancelled = true;
				q.cleanupAbort();
				q.resolveDone({
					ok: true,
					stopped: true
				});
			}
			if (slot.active) {
				activeFinished.push(slot.active.finished);
				if (slot.active.cancel) await slot.active.cancel();
			}
			cleanupSlotIfEmpty(slot);
		}
		for (const turn of Array.from(activeTurns)) if (turn.agentKey === agentKey) {
			await turn.cancel();
			await turn.closeMcp();
		}
		await bridgePool.retire(agentKey);
		if (activeFinished.length > 0) await Promise.allSettled(activeFinished);
		await bindings.clearAgent(agentKey);
		await transcriptStore?.retire(agentKey);
		await usageStore?.clearAgent(agentKey);
		sessionControlsRuntime.notify();
		notifyWorkState();
	}
	async function dispose() {
		disposed = true;
		await sessionControlsRuntime.dispose();
		for (const slot of Array.from(slots.values())) {
			const queuedItems = slot.queue.splice(0, slot.queue.length);
			for (const q of queuedItems) {
				q.cancelled = true;
				q.cleanupAbort();
				q.resolveDone({
					ok: true,
					stopped: true
				});
			}
		}
		slots.clear();
		const running = Array.from(activeTurns);
		activeTurns.clear();
		await Promise.all(running.map(async (turn) => {
			await turn.cancel();
			await turn.closeMcp();
		}));
		transcriptStore?.dispose();
		workStateListeners.clear();
		await bridgePool.dispose();
	}
	async function runOnce(turn) {
		return await executeStandaloneTurn({
			ctx,
			bridgePool,
			transcriptStore,
			usageStore,
			getProviderDefaults,
			isDisposed: () => disposed,
			registerActiveTurn: (entry) => {
				activeTurns.add(entry);
				return () => {
					activeTurns.delete(entry);
				};
			}
		}, turn);
	}
	return {
		run,
		runOnce,
		notifyRuntimeConfigSaved,
		retire,
		dispose,
		getConversationLabel: bindings.getConversationLabel,
		hasWorkingAgentInThread,
		subscribeWorkState,
		sessions: bindings.sessions,
		sessionControls: sessionControlsRuntime.controls,
		bindings
	};
}
// src/sops-completion.ts
var ANTIGRAVITY_AGENT_TYPE = "com.iloveitaly.antigravity/antigravity";
var LIST_SOPS_TIMEOUT_MS = 5e3;
var MAX_SOP_FILES = 200;
var MAX_READ_SUMMARIES = 50;
var MAX_SUMMARY_CHARS = 90;
function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function truncateSummary(text, max = MAX_SUMMARY_CHARS) {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= max) return collapsed;
	return `${collapsed.slice(0, max - 1)}…`;
}
/**
* Matches `sops/` after the start of text or a whitespace / opening delimiter,
* rejecting URL path segments or mid-word substrings.
*/
function sopsQuery(text, caret) {
	if (!Number.isInteger(caret) || caret < 0 || caret > text.length) return null;
	const match = text.slice(Math.max(0, caret - 160), caret).match(/(?:^|[\s([{])sops\/([^\s)\]}]*)$/u);
	if (!match) return null;
	const query = match[1] ?? "";
	const start = caret - query.length - 5;
	if (start < 0) return null;
	if (start > 0 && !/[\s([{]/u.test(text[start - 1] ?? "")) return null;
	return {
		start,
		end: caret,
		query
	};
}
/**
* Normalizes `find` stdout into sorted, deduplicated relative `.md` paths.
*/
function parseSopFileList(stdout) {
	const seen = /* @__PURE__ */ new Set();
	const paths = [];
	for (const rawLine of stdout.split(/\r?\n/)) {
		let cleaned = rawLine.trim().replace(/\\/g, "/");
		while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
		if (!cleaned || cleaned.startsWith("/")) continue;
		const segments = cleaned.split("/").filter((s) => s.length > 0 && s !== ".");
		if (segments.length === 0 || segments.some((s) => s === "..")) continue;
		const normalized = segments.join("/");
		if (!/\.md$/i.test(normalized)) continue;
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		paths.push(normalized);
	}
	paths.sort((a, b) => a.localeCompare(b, void 0, { sensitivity: "base" }) || a.localeCompare(b));
	return paths.slice(0, MAX_SOP_FILES);
}
/**
* Extracts a short subtitle for an SOP Markdown file from frontmatter `description:`
* or the first non-empty heading/body line.
*/
function extractMarkdownSummary(text) {
	const lines = text.split(/\r?\n/);
	let bodyStart = 0;
	if (lines[0]?.trim() === "---") {
		let closingIndex = -1;
		for (let i = 1; i < lines.length; i++) {
			if (lines[i]?.trim() === "---") {
				closingIndex = i;
				break;
			}
			const descMatch = /^\s*description\s*:\s*(.+?)\s*$/i.exec(lines[i] ?? "");
			if (descMatch) {
				const unquoted = descMatch[1].replace(/^(['"])(.*)\1$/, "$2").trim();
				if (unquoted.length > 0) return truncateSummary(unquoted);
			}
		}
		if (closingIndex !== -1) bodyStart = closingIndex + 1;
	}
	for (let i = bodyStart; i < lines.length; i++) {
		const raw = (lines[i] ?? "").trim();
		if (!raw) continue;
		const stripped = raw.replace(/^#+\s*/, "").replace(/\s*#+\s*$/, "").trim();
		if (stripped.length > 0) return truncateSummary(stripped);
	}
}
function buildSopsDirPath(workspace) {
	const trimmed = workspace.trim().replace(/\/+$/, "");
	return trimmed ? `${trimmed}/sops` : "sops";
}
var MAX_SOP_DEPTH = 4;
/**
* Normalizes `host.listFiles` results relative to `resolvedSopsDir` into sorted,
* deduplicated `.md` paths bounded to `MAX_SOP_DEPTH`.
*/
function normalizeListedSopPaths(resolvedSopsDir, listed) {
	const base = resolvedSopsDir.replace(/\\/g, "/").replace(/\/+$/, "");
	const prefix = base ? `${base}/` : "";
	const relativeLines = [];
	for (const entry of listed) {
		const full = entry.path.replace(/\\/g, "/");
		let rel;
		if (prefix && full.startsWith(prefix)) rel = full.slice(prefix.length);
		else if (!full.startsWith("/")) rel = full;
		else continue;
		const segments = rel.split("/").filter((s) => s.length > 0 && s !== ".");
		if (segments.length === 0 || segments.length > MAX_SOP_DEPTH) continue;
		relativeLines.push(segments.join("/"));
	}
	return parseSopFileList(relativeLines.join("\n"));
}
async function listWorkspaceSops(host, workspace, options) {
	if (!isValidWorkspace(workspace)) return {
		exists: false,
		items: []
	};
	const hasListFiles = typeof host?.listFiles === "function";
	const hasSpawn = typeof host?.spawn === "function";
	if (typeof host?.resolveDirectory !== "function" || !hasListFiles && !hasSpawn) return {
		exists: false,
		items: []
	};
	let resolvedSopsDir;
	try {
		resolvedSopsDir = await host.resolveDirectory(buildSopsDirPath(workspace), { create: false });
	} catch {
		return {
			exists: false,
			items: []
		};
	}
	let paths = [];
	if (hasListFiles) try {
		const listed = await host.listFiles(resolvedSopsDir, { suffix: ".md" });
		paths = normalizeListedSopPaths(resolvedSopsDir, listed);
	} catch {
		paths = [];
	}
	if (paths.length === 0 && hasSpawn) {
		let stdout = "";
		let timeout;
		try {
			const proc = await host.spawn("list-sops", {
				cwd: resolvedSopsDir,
				onStdout: (chunk) => {
					stdout += chunk;
				},
				onStderr: () => {}
			});
			const killPromise = new Promise((resolve) => {
				timeout = setTimeout(() => {
					proc.kill();
					resolve(null);
				}, LIST_SOPS_TIMEOUT_MS);
			});
			await Promise.race([proc.exited, killPromise]);
			paths = parseSopFileList(stdout);
		} catch {
			return {
				exists: true,
				items: []
			};
		} finally {
			if (timeout !== void 0) clearTimeout(timeout);
		}
	}
	if (paths.length === 0) return {
		exists: true,
		items: []
	};
	const decoder = new TextDecoder("utf-8", { fatal: false });
	const canRead = options?.readSummaries !== false && typeof host.readFile === "function";
	return {
		exists: true,
		items: await Promise.all(paths.map(async (relativePath, index) => {
			if (!canRead || index >= MAX_READ_SUMMARIES) return { relativePath };
			try {
				const bytes = await host.readFile(relativePath, { cwd: resolvedSopsDir });
				const summary = extractMarkdownSummary(decoder.decode(bytes));
				return summary ? {
					relativePath,
					summary
				} : { relativePath };
			} catch {
				return { relativePath };
			}
		}))
	};
}
function selectAntigravityAgents(agents, sessionScope) {
	const matchingType = agents.filter((agent) => agent.type === ANTIGRAVITY_AGENT_TYPE);
	if (!sessionScope || matchingType.length === 0) return matchingType;
	const scoped = matchingType.filter((agent) => agent.relay === sessionScope);
	return scoped.length > 0 ? scoped : matchingType;
}
/**
* Resolves the single addressed Antigravity agent without merging across agents.
*/
function resolveTargetAntigravityAgent(params) {
	const candidates = selectAntigravityAgents(params.agents, params.session?.scope);
	if (candidates.length === 0) return { status: "none" };
	if (params.composerRecipients && params.composerRecipients.length > 0) {
		const recipientSet = new Set(params.composerRecipients);
		const matched = candidates.filter((agent) => recipientSet.has(agent.pubkey));
		if (matched.length === 1) return {
			status: "resolved",
			agent: matched[0]
		};
		if (matched.length > 1) return { status: "ambiguous" };
		return { status: "none" };
	}
	const sortedByName = candidates.filter((agent) => agent.name.trim().length > 0).slice().sort((a, b) => b.name.length - a.name.length);
	const inlineMatches = [];
	for (const agent of sortedByName) if (new RegExp(`(?:^|[\\s([{])@${escapeRegExp(agent.name.trim())}(?=$|[\\s.,!?;:)\\]}])`, "i").test(params.observationText)) inlineMatches.push(agent);
	if (inlineMatches.length === 1) return {
		status: "resolved",
		agent: inlineMatches[0]
	};
	if (inlineMatches.length > 1) return { status: "ambiguous" };
	const channel = params.session?.channels?.get?.(params.channelId);
	if (channel && (channel.channelType === "dm" || channel.channelType === "solo")) {
		const roster = new Set(channel.participants ?? channel.members ?? []);
		if (roster.size > 0) {
			const matched = candidates.filter((agent) => roster.has(agent.pubkey));
			if (matched.length === 1) return {
				status: "resolved",
				agent: matched[0]
			};
			if (matched.length > 1) return { status: "ambiguous" };
		}
	}
	return { status: "none" };
}
function composerKeyFor(scope, channelId, threadRootId) {
	return `${scope}\0${channelId}\0${threadRootId ?? ""}`;
}
function registerSopsCompletion(ctx) {
	const conversation = ctx.conversation;
	if (!conversation || typeof conversation.registerCompletion !== "function") return { dispose() {} };
	const React = ctx.react;
	let disposed = false;
	const composerRecipientsMap = /* @__PURE__ */ new Map();
	const recipientListeners = /* @__PURE__ */ new Set();
	const listingCache = /* @__PURE__ */ new Map();
	function notifyRecipients() {
		for (const listener of Array.from(recipientListeners)) try {
			listener();
		} catch {}
	}
	function subscribeRecipients(listener) {
		recipientListeners.add(listener);
		return () => {
			recipientListeners.delete(listener);
		};
	}
	function cacheKeyFor(workspace, readSummaries) {
		return `${buildSopsDirPath(workspace)}:${readSummaries ? "summaries" : "paths-only"}`;
	}
	function getCachedListing(workspace, readSummaries = true) {
		const key = cacheKeyFor(workspace, readSummaries);
		const entry = listingCache.get(key);
		if (entry?.listing && entry.fetchedAt !== void 0 && Date.now() - entry.fetchedAt < 1e4) return entry.listing;
	}
	function ensureListing(workspace, readSummaries, onLoaded) {
		const cached = getCachedListing(workspace, readSummaries);
		if (cached) return cached;
		const key = cacheKeyFor(workspace, readSummaries);
		let entry = listingCache.get(key);
		if (!entry) {
			entry = {};
			listingCache.set(key, entry);
		}
		if (!entry.inFlight) {
			const targetEntry = entry;
			targetEntry.inFlight = listWorkspaceSops(ctx.host, workspace, { readSummaries }).then((listing) => {
				targetEntry.listing = listing;
				targetEntry.fetchedAt = Date.now();
				targetEntry.inFlight = void 0;
				if (!disposed) onLoaded();
				return listing;
			}, () => {
				targetEntry.inFlight = void 0;
				const empty = {
					exists: false,
					items: []
				};
				targetEntry.listing = empty;
				targetEntry.fetchedAt = Date.now();
				return empty;
			});
		}
	}
	function AntigravitySopContextTool(props) {
		const key = composerKeyFor(props.scope, props.channelId, props.threadRootId);
		const pubkeys = ((props.audience ? props.audience.recipients : props.recipients) ?? []).map((r) => r.pubkey);
		const serialized = pubkeys.join(",");
		React.useEffect(() => {
			composerRecipientsMap.set(key, pubkeys);
			notifyRecipients();
			return () => {
				composerRecipientsMap.delete(key);
				notifyRecipients();
			};
		}, [key, serialized]);
		return null;
	}
	if (typeof conversation.registerTool === "function") conversation.registerTool({
		id: "antigravity-sops-context",
		title: "Antigravity SOP context",
		component: AntigravitySopContextTool
	});
	function SopCompletion(props) {
		const { session, scope, channelId, threadRootId, observation, query, publish } = props;
		const [, setVersion] = React.useState(0);
		React.useEffect(() => {
			const bump = () => setVersion((n) => n + 1);
			const unsubAgents = ctx.agents.subscribe(bump);
			const unsubRecipients = subscribeRecipients(bump);
			return () => {
				unsubAgents();
				unsubRecipients();
			};
		}, []);
		const key = composerKeyFor(scope, channelId, threadRootId);
		const composerRecipients = composerRecipientsMap.get(key);
		const target = resolveTargetAntigravityAgent({
			agents: ctx.agents.snapshot().agents,
			composerRecipients,
			observationText: observation.text,
			session,
			channelId
		});
		const resolvedAgent = target.status === "resolved" ? target.agent : void 0;
		const isProtected = Boolean(resolvedAgent?.protection);
		const agentConfig = resolvedAgent ? normalizeConfig(resolvedAgent.config) : void 0;
		const workspace = agentConfig?.workspace ?? "";
		const readSummaries = !agentConfig?.sandbox;
		const cachedListing = target.status === "resolved" && resolvedAgent && !isProtected ? getCachedListing(workspace, readSummaries) : void 0;
		React.useEffect(() => {
			if (disposed) return void 0;
			let result;
			if (target.status === "ambiguous") result = {
				items: [],
				status: "Mention one Antigravity agent to browse SOPs."
			};
			else if (target.status === "resolved" && resolvedAgent && !isProtected) {
				const listing = cachedListing ?? ensureListing(workspace, readSummaries, () => {
					setVersion((n) => n + 1);
				});
				if (listing && listing.exists && listing.items.length > 0) {
					const needle = query.query.trim().toLowerCase();
					const filtered = listing.items.filter((item) => {
						if (!needle) return true;
						const rel = item.relativePath.toLowerCase();
						const prefixed = `sops/${rel}`;
						const summary = (item.summary ?? "").toLowerCase();
						return rel.includes(needle) || prefixed.includes(needle) || summary.includes(needle);
					}).slice(0, 50);
					if (filtered.length > 0) result = { items: filtered.map((item) => ({
						id: `sop:${resolvedAgent.key}:${item.relativePath}`,
						label: `sops/${item.relativePath}`,
						...item.summary ? { detail: item.summary } : {},
						edit: { text: `sops/${item.relativePath}` }
					})) };
				}
			}
			if (!result) return void 0;
			const withdraw = publish(result);
			return () => {
				if (typeof withdraw === "function") withdraw();
			};
		}, [
			target.status,
			resolvedAgent?.key,
			isProtected,
			workspace,
			readSummaries,
			cachedListing,
			query.query,
			query.start,
			query.end,
			publish
		]);
		return null;
	}
	conversation.registerCompletion({
		id: "antigravity-sops",
		title: "SOPs",
		endKeys: [],
		style: "mention",
		match: ({ text, start, end }) => start === end ? sopsQuery(text, start) : null,
		component: SopCompletion
	});
	return { dispose() {
		disposed = true;
		composerRecipientsMap.clear();
		recipientListeners.clear();
		listingCache.clear();
	} };
}
// src/transcript.tsx
var TRANSCRIPT_STORAGE_PREFIX = "com.iloveitaly.antigravity.transcript.v1:";
var STANDALONE_CONVERSATION_KEY = "__standalone__";
var MAX_TOOL_TEXT_LENGTH = 16e3;
var MAX_DIFF_TEXT_LENGTH = 16e3;
var MAX_SYSTEM_SECTION_LENGTH = 16e3;
var MAX_TRANSCRIPT_BYTES_PER_AGENT = 524288;
var STREAM_NOTIFY_THROTTLE_MS = 200;
var CONVERSATION_ROW_LIMIT = 30;
var TERMINAL_TOOL_STATUSES = /* @__PURE__ */ new Set([
	"completed",
	"failed",
	"cancelled"
]);
var POSTING_MCP_TOOL_RE = /^(?:run\s+)?(?:(?:mcp_+)?buzz_+|buzz\.|buzz:\s*)(send|reply_in_subthread)$/i;
var INLINE_PROMPT_TAGS = /* @__PURE__ */ new Set(["owner-section", "plugin-section"]);
var EVENT_PROMPT_TAGS = /* @__PURE__ */ new Set([
	"buzz-event",
	"new-message-arrived-while-you-were-working",
	"buzz-events"
]);
function transcriptStorageKey(agentKey) {
	return `${TRANSCRIPT_STORAGE_PREFIX}${agentKey}`;
}
function truncateText(text, limit) {
	if (text.length <= limit) return {
		text,
		truncated: false
	};
	return {
		text: `${text.slice(0, limit)}…`,
		truncated: true
	};
}
function formatStructuredText(value, limit = MAX_TOOL_TEXT_LENGTH) {
	if (value === void 0 || value === null) return {
		text: "",
		truncated: false
	};
	let raw;
	if (typeof value === "string") raw = value;
	else try {
		raw = JSON.stringify(value, null, 2);
	} catch {
		raw = String(value);
	}
	return truncateText(raw, limit);
}
function parsePromptSections(text, fallbackTag) {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const sections = [];
	const loose = [];
	let open;
	for (const line of trimmed.split(/\r?\n/)) {
		if (open) {
			if (line === `</${open.tag}>`) {
				const body = truncateText(open.lines.join("\n").trim(), MAX_SYSTEM_SECTION_LENGTH).text;
				if (body.length > 0) sections.push({
					tag: open.tag,
					body
				});
				open = void 0;
			} else open.lines.push(line);
			continue;
		}
		const start = /^<([a-zA-Z][a-zA-Z0-9_-]*)(?:\s[^<>]*)?>$/.exec(line);
		if (start?.[1] && !INLINE_PROMPT_TAGS.has(start[1])) open = {
			tag: start[1],
			lines: []
		};
		else loose.push(line);
	}
	if (open) loose.push(`<${open.tag}>`, ...open.lines);
	if (sections.length === 0) {
		const inlineSections = [];
		const tagRe = /<([a-zA-Z][a-zA-Z0-9_-]*)>\s*([\s\S]*?)\s*<\/\1>/g;
		let match;
		while ((match = tagRe.exec(trimmed)) !== null) {
			const tag = match[1];
			if (INLINE_PROMPT_TAGS.has(tag)) continue;
			const body = truncateText(match[2].trim(), MAX_SYSTEM_SECTION_LENGTH).text;
			if (body.length > 0) inlineSections.push({
				tag,
				body
			});
		}
		if (inlineSections.length > 0) return inlineSections;
	}
	const rest = loose.join("\n").trim();
	if (rest.length > 0 && (sections.length > 0 || fallbackTag)) sections.push({
		tag: fallbackTag ?? "text",
		body: truncateText(rest, MAX_SYSTEM_SECTION_LENGTH).text
	});
	return sections;
}
function readEventSectionRecord(body) {
	const exactMatch = /^(\{[^\n]*\})\nRequest: ("[^\n]*")$/.exec(body.trim());
	if (exactMatch?.[1] && exactMatch[2]) try {
		const event = JSON.parse(exactMatch[1]);
		const request = JSON.parse(exactMatch[2]);
		if (isRecord(event) && typeof request === "string") {
			const pubkey = nonEmptyString(event.pubkey);
			const author = nonEmptyString(event.display_name) ?? nonEmptyString(event.username);
			return {
				request,
				...pubkey ? { pubkey } : {},
				...author ? { author } : {}
			};
		}
	} catch {}
	try {
		const parsed = JSON.parse(body.trim());
		if (isRecord(parsed) && typeof parsed.content === "string") {
			const isCurrentEvent = typeof parsed.kind === "number" && parsed.author === void 0 && parsed.npub === void 0;
			const isLegacyEscapedRecord = typeof parsed.author === "string" || typeof parsed.npub === "string";
			if (!isCurrentEvent && !isLegacyEscapedRecord) return;
			const pubkey = nonEmptyString(parsed.pubkey);
			const author = nonEmptyString(parsed.author) ?? nonEmptyString(parsed.display_name) ?? nonEmptyString(parsed.username) ?? nonEmptyString(parsed.npub);
			return {
				request: parsed.content,
				...pubkey ? { pubkey } : {},
				...author ? { author } : {}
			};
		}
	} catch {}
}
function extractPromptDisplay(rawPromptText, sections, explicitAuthor, explicitPubkey) {
	const contents = [];
	const authors = [];
	const pubkeys = [];
	for (const section of sections) {
		if (!EVENT_PROMPT_TAGS.has(section.tag)) continue;
		const rec = readEventSectionRecord(section.body);
		if (!rec) continue;
		if (rec.request.length > 0) contents.push(rec.request);
		if (rec.author && !authors.includes(rec.author)) authors.push(rec.author);
		if (rec.pubkey) pubkeys.push(rec.pubkey);
	}
	const author = explicitAuthor ?? (authors.length > 0 ? authors.join(", ") : void 0);
	const authorPubkey = explicitPubkey ?? (contents.length > 0 && pubkeys.length === contents.length && new Set(pubkeys).size === 1 ? pubkeys[0] : void 0);
	if (contents.length > 0) return {
		text: contents.join("\n\n"),
		...author ? { author } : {},
		...authorPubkey ? { authorPubkey } : {}
	};
	return {
		text: rawPromptText,
		...author ? { author } : {},
		...authorPubkey ? { authorPubkey } : {}
	};
}
function extractChannelLabelFromSections(sections) {
	const ctxBody = sections.find((section) => section.tag === "context")?.body;
	if (!ctxBody) return void 0;
	const raw = /^Channel:\s*(.+?)(?:\s+\(#[^)\s]+\))?$/m.exec(ctxBody)?.[1]?.trim();
	if (!raw) return void 0;
	if (raw === "DM") return "DM";
	if (/^[0-9a-f]{16,}$/i.test(raw)) return void 0;
	return raw.startsWith("#") ? raw : `#${raw}`;
}
function conversationKeyForTurn(turn) {
	if (!turn.channelId) return STANDALONE_CONVERSATION_KEY;
	if (typeof turn.threadRootId === "string" && turn.threadRootId.length > 0) return `${turn.channelId}/${turn.threadRootId}`;
	return turn.channelId;
}
function extractChunkText(update) {
	const content = isRecord(update.content) ? update.content : void 0;
	if (content && content.type === "text" && typeof content.text === "string") return content.text;
	if (typeof update.text === "string") return update.text;
	return "";
}
function extractDiff(item) {
	if (item.type !== "diff") return void 0;
	const diffPath = nonEmptyString(item.path);
	if (!diffPath) return void 0;
	const rawNewText = typeof item.newText === "string" ? item.newText : typeof item.new_text === "string" ? item.new_text : "";
	const rawOldText = typeof item.oldText === "string" ? item.oldText : typeof item.old_text === "string" ? item.old_text : void 0;
	const newText = truncateText(rawNewText, MAX_DIFF_TEXT_LENGTH).text;
	const oldText = rawOldText !== void 0 ? truncateText(rawOldText, MAX_DIFF_TEXT_LENGTH).text : void 0;
	return oldText !== void 0 ? {
		path: diffPath,
		oldText,
		newText
	} : {
		path: diffPath,
		newText
	};
}
function extractContentTextAndDiffs(content) {
	const texts = [];
	const diffs = [];
	const items = Array.isArray(content) ? content : isRecord(content) ? [content] : [];
	for (const entry of items) {
		if (!isRecord(entry)) continue;
		const diff = extractDiff(entry);
		if (diff) {
			diffs.push(diff);
			continue;
		}
		if (entry.type === "text" && typeof entry.text === "string") {
			if (entry.text.length > 0) texts.push(entry.text);
			continue;
		}
		if (entry.type === "content" && isRecord(entry.content)) {
			if (entry.content.type === "text" && typeof entry.content.text === "string") {
				if (entry.content.text.length > 0) texts.push(entry.content.text);
			}
		}
	}
	return {
		texts,
		diffs
	};
}
function addUniquePath(paths, candidate) {
	const p = nonEmptyString(candidate);
	if (p && !paths.includes(p)) paths.push(p);
}
function collectInputPaths(paths, input) {
	if (!isRecord(input)) return;
	for (const key of [
		"file_path",
		"filePath",
		"path",
		"target_file",
		"filename"
	]) addUniquePath(paths, input[key]);
}
function cloneTurn(turn) {
	return JSON.parse(JSON.stringify(turn));
}
function parsePersistedTurns(raw) {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return (Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.turns) ? parsed.turns : []).filter((entry) => isRecord(entry) && typeof entry.turnId === "string" && typeof entry.startedAt === "number" && Array.isArray(entry.items));
	} catch {
		return [];
	}
}
function serializePersistedTurns(turns) {
	return JSON.stringify({
		version: 1,
		turns
	});
}
function filterTurnsForConversation(turns, conversationKey) {
	if (!conversationKey) return turns;
	const filtered = turns.filter((t) => conversationKeyForTurn(t) === conversationKey);
	if (filtered.length > 0 && !filtered[0].newSession && !filtered[0].continued) return [{
		...filtered[0],
		continued: true
	}, ...filtered.slice(1)];
	return filtered;
}
function createTranscriptStore(storage) {
	let turnSeq = 1;
	const activeByAgent = /* @__PURE__ */ new Map();
	const persistedCacheByAgent = /* @__PURE__ */ new Map();
	const hydratePromisesByAgent = /* @__PURE__ */ new Map();
	const revisionsByAgent = /* @__PURE__ */ new Map();
	const listenersByAgent = /* @__PURE__ */ new Map();
	const writeQueuesByAgent = /* @__PURE__ */ new Map();
	const retireGenerationByAgent = /* @__PURE__ */ new Map();
	const notifyTimersByAgent = /* @__PURE__ */ new Map();
	function bumpRevision(agentKey) {
		const pendingTimer = notifyTimersByAgent.get(agentKey);
		if (pendingTimer) {
			clearTimeout(pendingTimer);
			notifyTimersByAgent.delete(agentKey);
		}
		revisionsByAgent.set(agentKey, (revisionsByAgent.get(agentKey) ?? 0) + 1);
		const listeners = listenersByAgent.get(agentKey);
		if (!listeners) return;
		for (const listener of Array.from(listeners)) try {
			listener();
		} catch {}
	}
	function scheduleRevisionBump(agentKey) {
		if (notifyTimersByAgent.has(agentKey)) return;
		const timer = setTimeout(() => {
			notifyTimersByAgent.delete(agentKey);
			bumpRevision(agentKey);
		}, STREAM_NOTIFY_THROTTLE_MS);
		notifyTimersByAgent.set(agentKey, timer);
	}
	function enqueueWrite(agentKey, task) {
		const next = (writeQueuesByAgent.get(agentKey) ?? Promise.resolve()).catch(() => {}).then(task);
		writeQueuesByAgent.set(agentKey, next);
		const cleanup = () => {
			if (writeQueuesByAgent.get(agentKey) === next) writeQueuesByAgent.delete(agentKey);
		};
		next.then(cleanup, cleanup);
		return next;
	}
	async function loadPersistedTurns(agentKey) {
		const pendingWrite = writeQueuesByAgent.get(agentKey);
		if (pendingWrite) await pendingWrite.catch(() => {});
		const cached = persistedCacheByAgent.get(agentKey);
		if (cached !== void 0) return cached;
		let inFlight = hydratePromisesByAgent.get(agentKey);
		if (!inFlight) {
			const retireGenAtStart = retireGenerationByAgent.get(agentKey) ?? 0;
			const key = transcriptStorageKey(agentKey);
			const syncRaw = storage.get(key);
			inFlight = (syncRaw !== null ? Promise.resolve(syncRaw) : storage.read(key)).then((raw) => {
				const parsed = parsePersistedTurns(raw);
				if ((retireGenerationByAgent.get(agentKey) ?? 0) === retireGenAtStart && !persistedCacheByAgent.has(agentKey)) persistedCacheByAgent.set(agentKey, parsed);
				return persistedCacheByAgent.get(agentKey) ?? parsed;
			}).finally(() => {
				if (hydratePromisesByAgent.get(agentKey) === inFlight) hydratePromisesByAgent.delete(agentKey);
			});
			hydratePromisesByAgent.set(agentKey, inFlight);
		}
		return await inFlight;
	}
	function persistTurn(agentKey, completedTurn, expectedRetireGen) {
		const snapshot = cloneTurn(completedTurn);
		return enqueueWrite(agentKey, async () => {
			if ((retireGenerationByAgent.get(agentKey) ?? 0) !== expectedRetireGen) return;
			const key = transcriptStorageKey(agentKey);
			const cached = persistedCacheByAgent.get(agentKey);
			const existing = cached ? [...cached] : parsePersistedTurns(storage.get(key) ?? await storage.read(key));
			const idx = existing.findIndex((t) => t.turnId === snapshot.turnId);
			if (idx >= 0) existing[idx] = snapshot;
			else existing.push(snapshot);
			const trimmed = existing.length > 50 ? existing.slice(existing.length - 50) : existing;
			let serialized = serializePersistedTurns(trimmed);
			while (serialized.length > MAX_TRANSCRIPT_BYTES_PER_AGENT && trimmed.length > 1) {
				trimmed.shift();
				serialized = serializePersistedTurns(trimmed);
			}
			await storage.set(key, serialized);
			if ((retireGenerationByAgent.get(agentKey) ?? 0) === expectedRetireGen) persistedCacheByAgent.set(agentKey, trimmed);
		});
	}
	function beginTurn(input) {
		const turnRetireGen = retireGenerationByAgent.get(input.agentKey) ?? 0;
		const startedAt = Date.now();
		const turnId = `turn-${startedAt}-${turnSeq++}`;
		let itemSeq = 1;
		const nextItemId = () => `${turnId}-item-${itemSeq++}`;
		const items = [];
		if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
			const sections = parsePromptSections(input.systemPrompt, "system");
			if (sections.length > 0) items.push({
				id: nextItemId(),
				at: startedAt,
				type: "system",
				sections
			});
		}
		const promptSectionsList = parsePromptSections(input.promptText);
		const promptDisplay = extractPromptDisplay(input.promptText, promptSectionsList, input.author, input.authorPubkey);
		items.push({
			id: nextItemId(),
			at: startedAt,
			type: "prompt",
			text: promptDisplay.text,
			...promptDisplay.author ? { author: promptDisplay.author } : {},
			...promptDisplay.authorPubkey ? { authorPubkey: promptDisplay.authorPubkey } : {},
			sections: promptSectionsList,
			steer: false
		});
		const turn = {
			turnId,
			channelId: input.channelId,
			threadRootId: input.threadRootId,
			...input.where ? { where: input.where } : {},
			...input.source ? { source: input.source } : {},
			triggeringEventIds: [...input.triggeringEventIds ?? []],
			...input.sessionId ? { sessionId: input.sessionId } : {},
			newSession: input.newSession,
			...input.continued !== void 0 ? { continued: input.continued } : {},
			config: [...input.config ?? []],
			startedAt,
			partial: true,
			items
		};
		const toolsByCallId = /* @__PURE__ */ new Map();
		const rawNameByCallId = /* @__PURE__ */ new Map();
		const postedTextByCallId = /* @__PURE__ */ new Map();
		const erroredCallIds = /* @__PURE__ */ new Set();
		const replacedMessageByCallId = /* @__PURE__ */ new Map();
		const consumedMcpByCallId = /* @__PURE__ */ new Map();
		const pendingMcpPostingResults = [];
		let finished = false;
		let agentActive = activeByAgent.get(input.agentKey);
		if (!agentActive) {
			agentActive = /* @__PURE__ */ new Map();
			activeByAgent.set(input.agentKey, agentActive);
		}
		agentActive.set(turnId, turn);
		bumpRevision(input.agentKey);
		function ensureToolItem(toolCallId, update) {
			let existing = toolsByCallId.get(toolCallId);
			if (!existing) {
				const at = Date.now();
				existing = {
					id: nextItemId(),
					at,
					type: "tool",
					toolCallId,
					title: update ? formatTranscriptToolTitle(update) : "tool",
					kind: (update ? nonEmptyString(update.kind) : void 0) ?? "other",
					status: (update ? nonEmptyString(update.status) : void 0) ?? "in_progress",
					input: "",
					output: "",
					diffs: [],
					paths: [],
					truncated: false
				};
				toolsByCallId.set(toolCallId, existing);
				turn.items.push(existing);
			}
			return existing;
		}
		function consumeMatchingMcpResult(toolCallId, postingToolName) {
			const already = consumedMcpByCallId.get(toolCallId);
			if (already) return already;
			const targetName = postingToolName.toLowerCase();
			const idx = pendingMcpPostingResults.findIndex((entry) => entry.toolName.toLowerCase() === targetName);
			if (idx < 0) return void 0;
			const [matched] = pendingMcpPostingResults.splice(idx, 1);
			consumedMcpByCallId.set(toolCallId, matched);
			return matched;
		}
		function recordMcpToolResult(event) {
			if (finished) return;
			if (event.toolName === "send" || event.toolName === "reply_in_subthread") pendingMcpPostingResults.push(event);
		}
		function handleUpdate(update) {
			if (finished) return;
			const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
			let changed = false;
			switch (kind) {
				case "agent_thought_chunk": {
					const text = extractChunkText(update);
					if (!text) break;
					const last = turn.items[turn.items.length - 1];
					if (last && last.type === "thought") last.text += text;
					else turn.items.push({
						id: nextItemId(),
						at: Date.now(),
						type: "thought",
						text
					});
					changed = true;
					break;
				}
				case "agent_message_chunk": {
					const text = extractChunkText(update);
					if (!text) break;
					const last = turn.items[turn.items.length - 1];
					if (last && last.type === "message" && !last.posted) last.text += text;
					else turn.items.push({
						id: nextItemId(),
						at: Date.now(),
						type: "message",
						text
					});
					changed = true;
					break;
				}
				case "tool_call":
				case "tool_call_update": {
					const toolCallId = nonEmptyString(update.toolCallId) ?? `call-${itemSeq}`;
					const toolItem = ensureToolItem(toolCallId, update);
					const rawToolName = nonEmptyString(update.name) ?? nonEmptyString(update.title);
					if (rawToolName) rawNameByCallId.set(toolCallId, rawToolName);
					if (nonEmptyString(update.title) || nonEmptyString(update.name)) toolItem.title = formatTranscriptToolTitle(update, toolItem.title);
					const toolKind = nonEmptyString(update.kind);
					if (toolKind) toolItem.kind = toolKind;
					const status = nonEmptyString(update.status);
					if (status) {
						toolItem.status = status;
						if (TERMINAL_TOOL_STATUSES.has(status) && toolItem.completedAt === void 0) toolItem.completedAt = Date.now();
					}
					const rawInput = update.rawInput !== void 0 ? update.rawInput : update.args !== void 0 ? update.args : void 0;
					if (rawInput !== void 0) {
						const formatted = formatStructuredText(rawInput);
						if (formatted.text.length > 0) {
							toolItem.input = formatted.text;
							if (formatted.truncated) toolItem.truncated = true;
						}
						collectInputPaths(toolItem.paths, rawInput);
						if (isRecord(rawInput) && nonEmptyString(rawInput.text)) postedTextByCallId.set(toolCallId, String(rawInput.text));
					}
					if (Array.isArray(update.locations)) {
						for (const loc of update.locations) if (isRecord(loc)) addUniquePath(toolItem.paths, loc.path);
					}
					const { texts, diffs } = extractContentTextAndDiffs(update.content);
					for (const diff of diffs) {
						const existingIdx = toolItem.diffs.findIndex((d) => d.path === diff.path);
						if (existingIdx >= 0) toolItem.diffs[existingIdx] = diff;
						else toolItem.diffs.push(diff);
						addUniquePath(toolItem.paths, diff.path);
					}
					if (texts.length > 0) {
						const formatted = truncateText(texts.join("\n"), MAX_TOOL_TEXT_LENGTH);
						toolItem.output = formatted.text;
						if (formatted.truncated) toolItem.truncated = true;
					} else if (update.rawOutput !== void 0) {
						const formatted = formatStructuredText(update.rawOutput);
						if (formatted.text.length > 0) {
							toolItem.output = formatted.text;
							if (formatted.truncated) toolItem.truncated = true;
						}
					}
					if (isRecord(update.rawOutput) && update.rawOutput.isError === true) erroredCallIds.add(toolCallId);
					const knownName = rawNameByCallId.get(toolCallId) ?? toolItem.title;
					const postingMatch = POSTING_MCP_TOOL_RE.exec(knownName.trim());
					if (postingMatch && toolItem.status === "completed") {
						const consumedMcp = consumeMatchingMcpResult(toolCallId, postingMatch[1]);
						if (consumedMcp && !consumedMcp.succeeded) erroredCallIds.add(toolCallId);
						if (!erroredCallIds.has(toolCallId)) {
							const postedText = postedTextByCallId.get(toolCallId) ?? consumedMcp?.postedText;
							const messageId = extractSentEventIds(toolItem.output)[0] ?? extractSentEventIdFromMcpResult(update.rawOutput) ?? consumedMcp?.sentMessageId;
							if (postedText) {
								const existingPosted = replacedMessageByCallId.get(toolCallId);
								if (existingPosted) {
									existingPosted.text = postedText;
									if (messageId) existingPosted.messageId = messageId;
								} else {
									const msgItem = {
										id: toolItem.id,
										at: toolItem.at,
										type: "message",
										text: postedText,
										posted: true,
										...messageId ? { messageId } : {}
									};
									replacedMessageByCallId.set(toolCallId, msgItem);
									const idx = turn.items.indexOf(toolItem);
									if (idx >= 0) turn.items[idx] = msgItem;
									else turn.items.push(msgItem);
								}
							}
						}
					}
					changed = true;
					break;
				}
				case "plan": {
					const entries = (Array.isArray(update.entries) ? update.entries : []).filter((e) => isRecord(e) && typeof e.content === "string").map((e) => ({
						content: e.content,
						status: nonEmptyString(e.status) ?? "pending"
					}));
					if (entries.length === 0) break;
					const last = turn.items[turn.items.length - 1];
					if (last && last.type === "plan") {
						last.at = Date.now();
						last.entries = entries;
					} else turn.items.push({
						id: nextItemId(),
						at: Date.now(),
						type: "plan",
						entries
					});
					changed = true;
					break;
				}
				case "usage_update": if (typeof update.used === "number" && Number.isFinite(update.used) && typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
					turn.context = {
						used: update.used,
						size: update.size
					};
					changed = true;
				}
			}
			if (changed) {
				if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") scheduleRevisionBump(input.agentKey);
				else bumpRevision(input.agentKey);
			}
		}
		function handlePermission(decision) {
			if (finished) return;
			const toolCall = decision.toolCall;
			const toolCallId = nonEmptyString(toolCall?.toolCallId);
			if (!toolCallId) return;
			const toolItem = ensureToolItem(toolCallId, toolCall);
			toolItem.permission = {
				options: decision.options.map((o) => nonEmptyString(o.name) ?? o.optionId),
				outcome: decision.selectedOptionId ?? decision.outcome
			};
			bumpRevision(input.agentKey);
		}
		function recordSteer(steerInput) {
			if (finished) return;
			if (steerInput.triggeringEventIds) {
				for (const id of steerInput.triggeringEventIds) if (id && !turn.triggeringEventIds.includes(id)) turn.triggeringEventIds.push(id);
			}
			const steerSections = parsePromptSections(steerInput.text);
			const steerDisplay = extractPromptDisplay(steerInput.text, steerSections, steerInput.author, steerInput.authorPubkey);
			turn.items.push({
				id: nextItemId(),
				at: Date.now(),
				type: "prompt",
				text: steerDisplay.text,
				...steerDisplay.author ? { author: steerDisplay.author } : {},
				...steerDisplay.authorPubkey ? { authorPubkey: steerDisplay.authorPubkey } : {},
				sections: steerSections,
				steer: true
			});
			bumpRevision(input.agentKey);
		}
		async function finish(result) {
			if (finished) return;
			finished = true;
			const endedAt = Date.now();
			turn.endedAt = endedAt;
			turn.partial = false;
			turn.outcome = result.outcome;
			if (result.stopReason !== void 0) turn.stopReason = result.stopReason;
			if (result.error !== void 0) turn.error = result.error;
			if (result.fallbackReplyPosted && result.fallbackReplyPosted.trim().length > 0) {
				let marked = false;
				for (let i = turn.items.length - 1; i >= 0; i--) {
					const item = turn.items[i];
					if (item.type === "message" && !item.posted) {
						item.posted = true;
						if (result.fallbackReplyMessageId) item.messageId = result.fallbackReplyMessageId;
						marked = true;
						break;
					}
				}
				if (!marked) turn.items.push({
					id: nextItemId(),
					at: endedAt,
					type: "message",
					text: result.fallbackReplyPosted,
					posted: true,
					...result.fallbackReplyMessageId ? { messageId: result.fallbackReplyMessageId } : {}
				});
			}
			if (result.outcome === "stopped" || result.outcome === "error") {
				const finalStatus = result.outcome === "stopped" ? "cancelled" : "failed";
				for (const toolItem of toolsByCallId.values()) if (!TERMINAL_TOOL_STATUSES.has(toolItem.status)) {
					toolItem.status = finalStatus;
					toolItem.completedAt = endedAt;
				}
			}
			try {
				if ((retireGenerationByAgent.get(input.agentKey) ?? 0) === turnRetireGen) await persistTurn(input.agentKey, turn, turnRetireGen);
			} finally {
				const active = activeByAgent.get(input.agentKey);
				if (active) {
					active.delete(turnId);
					if (active.size === 0) activeByAgent.delete(input.agentKey);
				}
				bumpRevision(input.agentKey);
			}
		}
		return {
			turnId,
			recordSteer,
			recordMcpToolResult,
			handleUpdate,
			handlePermission,
			finish
		};
	}
	async function readTurns(agentKey, signal, options) {
		if (signal?.aborted) return void 0;
		const persisted = await loadPersistedTurns(agentKey);
		if (signal?.aborted) return void 0;
		const active = activeByAgent.get(agentKey);
		let combined;
		if (!active || active.size === 0) combined = persisted;
		else {
			const seenIds = new Set(persisted.map((t) => t.turnId));
			const next = [...persisted];
			for (const liveTurn of active.values()) if (!seenIds.has(liveTurn.turnId)) next.push(cloneTurn(liveTurn));
			combined = next;
		}
		return filterTurnsForConversation(combined, options?.conversationKey);
	}
	async function read(agentKey, signal, options) {
		const turns = await readTurns(agentKey, signal, options);
		if (!turns) return void 0;
		if (options?.conversationKey && turns.length === 0 && !options.working) return;
		return { turns };
	}
	async function readLatest(agentKey, signal, options) {
		return await readTurns(agentKey, signal, options);
	}
	function getLiveStatus(agentKey, conversationKey) {
		const active = activeByAgent.get(agentKey);
		let activeCount = 0;
		if (active) {
			if (!conversationKey) activeCount = active.size;
			else for (const turn of active.values()) if (conversationKeyForTurn(turn) === conversationKey) activeCount += 1;
		}
		return {
			working: activeCount > 0,
			revision: revisionsByAgent.get(agentKey) ?? 0,
			activeTurns: activeCount
		};
	}
	function getHydratedTurns(agentKey) {
		const persisted = persistedCacheByAgent.get(agentKey);
		const active = activeByAgent.get(agentKey);
		const activeList = active ? Array.from(active.values()) : [];
		if (persisted === void 0) return {
			hydrated: false,
			turns: activeList
		};
		if (activeList.length === 0) return {
			hydrated: true,
			turns: persisted
		};
		const seenIds = new Set(persisted.map((t) => t.turnId));
		const combined = [...persisted];
		for (const liveTurn of activeList) if (!seenIds.has(liveTurn.turnId)) combined.push(liveTurn);
		return {
			hydrated: true,
			turns: combined
		};
	}
	async function ensureHydrated(agentKey) {
		const wasCached = persistedCacheByAgent.has(agentKey);
		await loadPersistedTurns(agentKey);
		if (!wasCached) bumpRevision(agentKey);
	}
	function subscribe(agentKey, listener) {
		let set = listenersByAgent.get(agentKey);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			listenersByAgent.set(agentKey, set);
		}
		set.add(listener);
		return () => {
			const current = listenersByAgent.get(agentKey);
			if (!current) return;
			current.delete(listener);
			if (current.size === 0) listenersByAgent.delete(agentKey);
		};
	}
	async function retire(agentKey) {
		retireGenerationByAgent.set(agentKey, (retireGenerationByAgent.get(agentKey) ?? 0) + 1);
		activeByAgent.delete(agentKey);
		persistedCacheByAgent.set(agentKey, []);
		hydratePromisesByAgent.delete(agentKey);
		await enqueueWrite(agentKey, async () => {
			await storage.set(transcriptStorageKey(agentKey), null);
			persistedCacheByAgent.set(agentKey, []);
		});
		bumpRevision(agentKey);
	}
	function dispose() {
		for (const timer of notifyTimersByAgent.values()) clearTimeout(timer);
		notifyTimersByAgent.clear();
		activeByAgent.clear();
		persistedCacheByAgent.clear();
		hydratePromisesByAgent.clear();
		listenersByAgent.clear();
	}
	return {
		beginTurn,
		read,
		readLatest,
		getLiveStatus,
		getHydratedTurns,
		ensureHydrated,
		subscribe,
		retire,
		dispose
	};
}
function shortConversationId(id) {
	return id.length > 8 ? id.slice(0, 8) : id;
}
function formatRowTimestamp(ms) {
	if (!ms || !Number.isFinite(ms)) return void 0;
	try {
		return new Date(ms).toLocaleString(void 0, {
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit"
		});
	} catch {
		return;
	}
}
function formatActivityRowTitle(row) {
	if (row.standalone) return "Standalone runs";
	const channelLabel = row.where || (row.channelId ? shortConversationId(row.channelId) : "Conversation");
	if (row.root) return `${channelLabel} · Thread ${shortConversationId(row.root)}`;
	return channelLabel;
}
function buildConversationRows(input) {
	const byKey = /* @__PURE__ */ new Map();
	for (const session of input.sessionsList) {
		const key = session.root ? `${session.channelId}/${session.root}` : session.channelId;
		const where = input.getConversationLabel?.(input.agentKey, key) ?? input.getConversationLabel?.(input.agentKey, session.channelId);
		byKey.set(key, {
			key,
			channelId: session.channelId,
			...session.root ? { root: session.root } : {},
			...where ? { where } : {},
			...session.at !== void 0 ? { at: session.at } : {},
			status: session.status === "Working" ? "Working" : "Idle",
			hasActivity: true
		});
	}
	for (const turn of input.turns) {
		const key = conversationKeyForTurn(turn);
		const isStandalone = key === STANDALONE_CONVERSATION_KEY;
		const existing = byKey.get(key);
		const turnAt = turn.endedAt ?? turn.startedAt;
		const turnWorking = turn.partial && !turn.endedAt;
		const turnLabel = turn.where ?? (!isStandalone ? input.getConversationLabel?.(input.agentKey, key) ?? extractChannelLabelFromSections(turn.items.filter((item) => item.type === "prompt").flatMap((item) => item.sections)) : void 0);
		if (existing) byKey.set(key, {
			...existing,
			...existing.where ? {} : turnLabel ? { where: turnLabel } : {},
			at: Math.max(existing.at ?? 0, turnAt),
			status: existing.status === "Working" || turnWorking ? "Working" : "Idle",
			hasActivity: true
		});
		else byKey.set(key, {
			key,
			channelId: turn.channelId,
			...typeof turn.threadRootId === "string" && turn.threadRootId.length > 0 ? { root: turn.threadRootId } : {},
			...isStandalone ? { standalone: true } : {},
			...turnLabel ? { where: turnLabel } : {},
			at: turnAt,
			status: turnWorking ? "Working" : "Idle",
			hasActivity: true
		});
	}
	return Array.from(byKey.values()).sort((a, b) => {
		const workingDiff = Number(b.status === "Working") - Number(a.status === "Working");
		if (workingDiff !== 0) return workingDiff;
		const sameChannelDiff = Number(Boolean(input.openedChannelId && b.channelId === input.openedChannelId)) - Number(Boolean(input.openedChannelId && a.channelId === input.openedChannelId));
		const atDiff = (b.at ?? 0) - (a.at ?? 0);
		if (atDiff !== 0) return atDiff;
		return sameChannelDiff;
	});
}
function createActivityTab(ctx, store, options) {
	const React = ctx.react;
	function readHostUi() {
		try {
			const candidate = ctx.reflect?.get?.("ui");
			if (candidate && typeof candidate === "object") return candidate;
		} catch {}
	}
	function renderActionButton(label, ariaLabel, onClick) {
		const HostButton = readHostUi()?.Button;
		if (typeof HostButton === "function") return /* @__PURE__ */ React.createElement(HostButton, {
			type: "button",
			variant: "subtle",
			size: "sm",
			"aria-label": ariaLabel,
			onClick
		}, label);
		return /* @__PURE__ */ React.createElement("button", {
			type: "button",
			className: "buzz-button",
			"aria-label": ariaLabel,
			onClick
		}, label);
	}
	function renderTimestampNode(atMs) {
		if (atMs === void 0 || !Number.isFinite(atMs) || atMs <= 0) return void 0;
		const HostRelativeTime = readHostUi()?.RelativeTime;
		if (typeof HostRelativeTime === "function") return /* @__PURE__ */ React.createElement(HostRelativeTime, {
			time: Math.floor(atMs / 1e3),
			format: "short"
		});
		return formatRowTimestamp(atMs);
	}
	function ActivityDirectoryView(props) {
		const { agent, conversation, initialTranscript, close, openConversation, TranscriptPanel, Subview, useOpenTranscript } = props;
		const [, setTick] = React.useState(0);
		const [refreshNonce, setRefreshNonce] = React.useState(0);
		React.useEffect(() => {
			const bump = () => setTick((n) => n + 1);
			const unsubStore = store.subscribe(agent.key, bump);
			const unsubSessions = options?.sessions?.subscribe(bump);
			store.ensureHydrated(agent.key);
			return () => {
				unsubStore();
				unsubSessions?.();
			};
		}, [agent.key]);
		const liveStatus = store.getLiveStatus(agent.key);
		const hydratedState = store.getHydratedTurns(agent.key);
		const sessionsList = options?.sessions?.list(agent.key) ?? [];
		const rows = buildConversationRows({
			agentKey: agent.key,
			sessionsList,
			turns: hydratedState.turns,
			getConversationLabel: options?.getConversationLabel,
			openedChannelId: conversation?.channelId
		});
		const scope = normalizeConfig(agent.config).scope;
		const isInvocation = Boolean(conversation?.invocation && conversation.rootId);
		const here = conversation ? (() => {
			const threadKey = conversation.rootId ? `${conversation.channelId}/${conversation.rootId}` : void 0;
			const matched = (threadKey ? rows.find((row) => row.key === threadKey) : void 0) ?? (!isInvocation ? rows.find((row) => row.key === conversation.channelId) : void 0);
			if (matched) return matched;
			const fallbackRoot = isInvocation || scope === "thread" ? conversation.rootId : void 0;
			const fallbackKey = fallbackRoot ? `${conversation.channelId}/${fallbackRoot}` : conversation.channelId;
			const where = options?.getConversationLabel?.(agent.key, fallbackKey) ?? (!isInvocation ? options?.getConversationLabel?.(agent.key, conversation.channelId) : void 0);
			return {
				key: fallbackKey,
				channelId: conversation.channelId,
				...fallbackRoot ? { root: fallbackRoot } : {},
				...where ? { where } : {},
				hasActivity: false
			};
		})() : void 0;
		const searching = !hydratedState.hydrated && !here?.hasActivity;
		const { open, show, back } = useOpenTranscript(conversation, formatActivityRowTitle, initialTranscript ? {
			initial: here?.hasActivity ? here : void 0,
			searching,
			opening: initialTranscript.opening,
			done: initialTranscript.done
		} : void 0, close);
		const selectedRow = open && (rows.find((row) => row.key === open.key) ?? (here && here.key === open.key ? here : open));
		const recentRows = rows.filter((row) => row.key !== here?.key).slice(0, CONVERSATION_ROW_LIMIT);
		const selectedStatus = selectedRow ? store.getLiveStatus(agent.key, selectedRow.key) : void 0;
		const selectedWorking = Boolean(selectedRow && (selectedRow.status === "Working" || selectedStatus?.working));
		const currentPlaceLabel = here?.root ? "thread" : "channel";
		if (agent.protection) return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				padding: "var(--space-4, 16px)",
				color: "var(--text-secondary, inherit)"
			}
		}, /* @__PURE__ */ React.createElement("p", null, PROTECTION_UNAVAILABLE));
		const hostUi = readHostUi();
		const HostSettingsGroup = typeof hostUi?.SettingsGroup === "function" ? hostUi.SettingsGroup : void 0;
		const HostPreferenceRow = typeof hostUi?.PreferenceRow === "function" ? hostUi.PreferenceRow : void 0;
		const HostEmptyState = typeof hostUi?.EmptyState === "function" ? hostUi.EmptyState : void 0;
		const renderHereCard = () => {
			if (!here) return null;
			const hereTitle = here.hasActivity ? formatActivityRowTitle(here) : "No Antigravity session here yet";
			const hereTimeNode = here.hasActivity ? renderTimestampNode(here.at) : void 0;
			const hereSubtitle = here.hasActivity ? here.status && hereTimeNode ? /* @__PURE__ */ React.createElement(React.Fragment, null, here.status, " · Last active ", hereTimeNode) : here.status ? here.status : hereTimeNode ? /* @__PURE__ */ React.createElement(React.Fragment, null, "Last active ", hereTimeNode) : "Antigravity session" : searching ? "Looking for an Antigravity session…" : `One starts when you mention this agent in this ${currentPlaceLabel}.`;
			const hereAction = here.hasActivity ? renderActionButton("View transcript", `View transcript: ${formatActivityRowTitle(here)}`, () => show(here)) : void 0;
			if (HostSettingsGroup && HostPreferenceRow) return /* @__PURE__ */ React.createElement(HostSettingsGroup, { layout: "rows" }, /* @__PURE__ */ React.createElement(HostPreferenceRow, {
				title: hereTitle,
				subtitle: hereSubtitle,
				trailing: hereAction
			}));
			return /* @__PURE__ */ React.createElement("div", {
				className: "ui-card",
				style: { padding: "var(--space-3, 12px)" }
			}, /* @__PURE__ */ React.createElement("div", { style: {
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: "var(--space-3, 12px)"
			} }, /* @__PURE__ */ React.createElement("div", { style: {
				minWidth: 0,
				flex: 1
			} }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 600 } }, hereTitle), /* @__PURE__ */ React.createElement("div", { style: {
				fontSize: "0.85em",
				color: "var(--text-secondary, inherit)",
				marginTop: "2px"
			} }, hereSubtitle)), hereAction ? /* @__PURE__ */ React.createElement("div", { style: {
				display: "flex",
				gap: "var(--space-2, 8px)",
				flexShrink: 0
			} }, hereAction) : null));
		};
		const renderRecentContent = () => {
			if (recentRows.length === 0) {
				if (HostEmptyState) return /* @__PURE__ */ React.createElement(HostEmptyState, {
					title: hydratedState.hydrated ? "No other conversations yet" : "Loading saved conversations…",
					description: hydratedState.hydrated ? "No other conversations saved in this app yet." : void 0,
					level: 4
				});
				return /* @__PURE__ */ React.createElement("div", {
					className: "ui-card",
					style: { padding: "var(--space-3, 12px)" }
				}, /* @__PURE__ */ React.createElement("p", { style: {
					margin: 0,
					color: "var(--text-secondary, inherit)"
				} }, hydratedState.hydrated ? "No other conversations saved in this app yet." : "Loading saved conversations…"));
			}
			if (HostSettingsGroup && HostPreferenceRow) return /* @__PURE__ */ React.createElement(HostSettingsGroup, { layout: "rows" }, recentRows.map((row) => {
				const rowTitle = formatActivityRowTitle(row);
				const kindLabel = row.standalone ? "Watch or timer" : row.root ? `Thread ${shortConversationId(row.root)}` : "Channel";
				const timeNode = renderTimestampNode(row.at);
				const subtitle = /* @__PURE__ */ React.createElement(React.Fragment, null, kindLabel, row.status ? ` · ${row.status}` : null, timeNode ? /* @__PURE__ */ React.createElement(React.Fragment, null, " · ", timeNode) : null);
				return /* @__PURE__ */ React.createElement(HostPreferenceRow, {
					key: row.key,
					title: rowTitle,
					subtitle,
					trailing: /* @__PURE__ */ React.createElement("div", { style: {
						display: "flex",
						gap: "var(--space-2, 8px)",
						flexShrink: 0
					} }, openConversation && row.channelId ? renderActionButton("Open", `Open conversation: ${rowTitle}`, () => openConversation(row.channelId, row.root)) : null, renderActionButton("View transcript", `View transcript: ${rowTitle}`, () => show(row)))
				});
			}));
			return /* @__PURE__ */ React.createElement("div", {
				className: "ui-card",
				style: { padding: "var(--space-3, 12px)" }
			}, /* @__PURE__ */ React.createElement("ul", { style: {
				listStyle: "none",
				margin: 0,
				padding: 0,
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-3, 12px)"
			} }, recentRows.map((row) => {
				const rowTitle = formatActivityRowTitle(row);
				const subtitleParts = [
					row.standalone ? "Watch or timer" : row.root ? `Thread ${shortConversationId(row.root)}` : "Channel",
					row.status,
					formatRowTimestamp(row.at)
				].filter(Boolean);
				return /* @__PURE__ */ React.createElement("li", {
					key: row.key,
					style: {
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: "var(--space-3, 12px)"
					}
				}, /* @__PURE__ */ React.createElement("div", { style: {
					minWidth: 0,
					flex: 1
				} }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 500 } }, rowTitle), /* @__PURE__ */ React.createElement("div", { style: {
					fontSize: "0.85em",
					color: "var(--text-secondary, inherit)",
					marginTop: "2px"
				} }, subtitleParts.join(" · "))), /* @__PURE__ */ React.createElement("div", { style: {
					display: "flex",
					gap: "var(--space-2, 8px)",
					flexShrink: 0
				} }, openConversation && row.channelId ? renderActionButton("Open", `Open conversation: ${rowTitle}`, () => openConversation(row.channelId, row.root)) : null, renderActionButton("View transcript", `View transcript: ${rowTitle}`, () => show(row))));
			})));
		};
		return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-4, 16px)"
			}
		}, here ? /* @__PURE__ */ React.createElement("section", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2, 8px)"
		} }, /* @__PURE__ */ React.createElement("h3", { style: {
			margin: 0,
			fontSize: "0.875rem",
			fontWeight: 600
		} }, `This ${currentPlaceLabel}`), renderHereCard()) : null, /* @__PURE__ */ React.createElement("section", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2, 8px)"
		} }, /* @__PURE__ */ React.createElement("h3", { style: {
			margin: 0,
			fontSize: "0.875rem",
			fontWeight: 600
		} }, "Recent conversations"), renderRecentContent()), selectedRow ? /* @__PURE__ */ React.createElement(Subview, {
			title: formatActivityRowTitle(selectedRow),
			backLabel: "Back to profile",
			onBack: back
		}, /* @__PURE__ */ React.createElement(TranscriptPanel, {
			key: `${agent.key}:${selectedRow.key}`,
			agent,
			read: (signal) => store.read(agent.key, signal, {
				conversationKey: selectedRow.key,
				working: selectedWorking
			}),
			readLatest: (signal) => store.readLatest(agent.key, signal, { conversationKey: selectedRow.key }),
			readKey: `antigravity:${agent.key}:${selectedRow.key}`,
			readAgain: `${liveStatus.revision}:${refreshNonce}`,
			onRefreshRequested: () => setRefreshNonce((n) => n + 1),
			working: selectedWorking,
			refreshWhileWorking: true,
			reading: "Loading Antigravity activity…",
			missing: "No Antigravity turns are stored for this conversation on this computer.",
			failed: "Could not load Antigravity activity",
			openConversation
		})) : null);
	}
	function ActivityLegacyTab(props) {
		const { agent, initialTranscript, openConversation } = props;
		const [, setTick] = React.useState(0);
		const [refreshNonce, setRefreshNonce] = React.useState(0);
		React.useEffect(() => {
			return store.subscribe(agent.key, () => {
				setTick((n) => n + 1);
			});
		}, [agent.key]);
		React.useEffect(() => {
			if (initialTranscript) initialTranscript.done();
		}, [initialTranscript?.opening]);
		const liveStatus = store.getLiveStatus(agent.key);
		if (agent.protection) return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				padding: "var(--space-4, 16px)",
				color: "var(--text-secondary, inherit)"
			}
		}, /* @__PURE__ */ React.createElement("p", null, PROTECTION_UNAVAILABLE));
		const TranscriptPanel = ctx.agents.ui?.Transcript;
		if (!TranscriptPanel) {
			const totalCount = parsePersistedTurns(ctx.agents.storage.get(transcriptStorageKey(agent.key))).length + liveStatus.activeTurns;
			return /* @__PURE__ */ React.createElement("div", {
				"data-buzz-ui": "",
				style: {
					padding: "var(--space-4, 16px)",
					color: "var(--text-secondary, inherit)"
				}
			}, /* @__PURE__ */ React.createElement("p", { style: {
				margin: 0,
				fontWeight: 600
			} }, "Activity transcript viewer is unavailable in this version of Buzz."), /* @__PURE__ */ React.createElement("p", { style: { margin: "var(--space-2, 8px) 0 0" } }, liveStatus.working ? "Antigravity is currently running a turn." : totalCount > 0 ? `${totalCount} recent Antigravity ${totalCount === 1 ? "turn is" : "turns are"} recorded in plugin storage.` : "No Antigravity activity recorded yet."));
		}
		return /* @__PURE__ */ React.createElement(TranscriptPanel, {
			agent,
			read: (signal) => store.read(agent.key, signal),
			readLatest: (signal) => store.readLatest(agent.key, signal),
			readKey: `antigravity:${agent.key}`,
			readAgain: `${liveStatus.revision}:${refreshNonce}`,
			onRefreshRequested: () => setRefreshNonce((n) => n + 1),
			working: liveStatus.working,
			refreshWhileWorking: true,
			reading: "Loading Antigravity activity…",
			missing: "No Antigravity activity recorded yet.",
			failed: "Could not load Antigravity activity.",
			openConversation
		});
	}
	function ActivityTab(props) {
		const ui = ctx.agents.ui;
		if (ui?.Transcript && typeof ui.Subview === "function" && typeof ui.useOpenTranscript === "function") return ActivityDirectoryView({
			...props,
			TranscriptPanel: ui.Transcript,
			Subview: ui.Subview,
			useOpenTranscript: ui.useOpenTranscript
		});
		return ActivityLegacyTab(props);
	}
	return {
		id: "activity",
		title: "Activity",
		role: "activity",
		component: ActivityTab
	};
}
// src/workspace-inspect.ts
var MAX_FIRST_LINE_CHARS = 80;
var MAX_PREVIEW_CHARS = 500;
function extractFirstLine(text) {
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const cleaned = trimmed.replace(/^#+\s*/, "").trim();
		if (!cleaned) continue;
		if (cleaned.length <= MAX_FIRST_LINE_CHARS) return cleaned;
		return `${cleaned.slice(0, 79)}…`;
	}
	return "(empty file)";
}
function buildPreview(text) {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_PREVIEW_CHARS) return trimmed;
	return `${trimmed.slice(0, 499)}…`;
}
async function inspectWorkspaceAgentsMd(host, workspace) {
	if (!isValidWorkspace(workspace)) return { status: "invalid" };
	if (typeof host?.resolveDirectory !== "function" || typeof host?.readFile !== "function") return { status: "unavailable" };
	const trimmed = workspace.trim();
	let resolvedDir;
	try {
		resolvedDir = await host.resolveDirectory(trimmed, { create: false });
	} catch {
		return { status: "directory-missing" };
	}
	let bytes;
	try {
		bytes = await host.readFile("AGENTS.md", { cwd: resolvedDir });
	} catch {
		return {
			status: "missing",
			resolvedDir
		};
	}
	const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
	return {
		status: "found",
		resolvedDir,
		bytes: bytes.byteLength,
		firstLine: extractFirstLine(decoded),
		preview: buildPreview(decoded)
	};
}
// src/ui.tsx
var EMPTY_MODELS = {
	current: "",
	models: []
};
var WORKSPACE_ERROR_TEXT = "Workspace must be an absolute path (starting with /) or under your home directory (starting with ~/).";
var SANDBOX_DESCRIPTION = "Off by default (Full access). Enable to run agy acp with --sandbox and restrict terminal commands using Antigravity's OS sandbox.";
var FULL_ACCESS_NOTICE = "Full access (default): agy acp runs without --sandbox and has direct access to your workspace files, local tools, and network. Buzz Nostr keys stay inside Buzz.";
var MINIMAL_PROMPT_DESCRIPTION = "Skip Buzz's default system prompt so <pwd>/AGENTS.md owns the agent's persona and behavior; keeps only minimal Buzz MCP routing instructions.";
var SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION = "Pass --include-default-customizations=false to agy acp so global ~/.gemini/config rules and skills do not interfere with this workspace's AGENTS.md.";
var WORKSPACE_INSPECT_DEBOUNCE_MS = 250;
function readPluginUi(ctx) {
	try {
		const candidate = ctx.reflect?.get?.("ui");
		if (candidate && typeof candidate === "object") return candidate;
	} catch {}
}
function readEditableConfig(config) {
	const normalized = normalizeConfig(config);
	return {
		...normalized,
		workspace: typeof config?.workspace === "string" ? config.workspace : normalized.workspace
	};
}
function toProbeAgent(agent, config) {
	if (agent) return {
		...agent,
		config
	};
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
		config
	};
}
function findSelectedModel(catalog, configuredModel) {
	const effectiveId = configuredModel.trim() || catalog.current.trim() || catalog.models[0]?.id || "";
	if (!effectiveId) return void 0;
	return catalog.models.find((m) => m.id === effectiveId);
}
function resolveEffortAfterModelChange(catalog, nextModelId, currentEffort) {
	if (isRouteModel(nextModelId)) return "";
	const trimmedEffort = currentEffort.trim();
	if (!trimmedEffort) return "";
	const nextModel = findSelectedModel(catalog, nextModelId);
	if (!nextModel) return trimmedEffort;
	return nextModel.efforts.some((e) => e.id === trimmedEffort) ? trimmedEffort : "";
}
function configsEqual(a, b) {
	return a.model === b.model && a.effort === b.effort && a.instructions === b.instructions && a.workspace === b.workspace && a.scope === b.scope && a.sandbox === b.sandbox && a.minimalPrompt === b.minimalPrompt && a.includeDefaultCustomizations === b.includeDefaultCustomizations;
}
function defaultsEqual(a, b) {
	return a.model.trim() === b.model.trim() && a.effort.trim() === b.effort.trim();
}
function modelFamilyOf(model) {
	const name = `${model.id} ${model.label}`.toLowerCase();
	if (/gemini/.test(name)) return "Gemini";
	if (/claude|anthropic|sonnet|opus|haiku|fable/.test(name)) return "Claude";
	if (/gpt|codex|openai/.test(name)) return "OpenAI";
	return "Other";
}
function groupModelsByFamily(models) {
	const map = /* @__PURE__ */ new Map();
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
function createAntigravityUi(deps) {
	const { ctx, provider, ensureChecked, getVersionText, getDefaults, saveDefaults, subscribeDefaults, models, onRuntimeConfigChanged } = deps;
	const React = ctx.react;
	const SETTINGS_DRAFT_EXPIRE_MS = 100;
	function reconcileDraftWithSaved(stored, nextSaved) {
		return {
			model: stored.draft.model === stored.base.model ? nextSaved.model : stored.draft.model,
			effort: stored.draft.effort === stored.base.effort ? nextSaved.effort : stored.draft.effort,
			instructions: stored.draft.instructions === stored.base.instructions ? nextSaved.instructions : stored.draft.instructions,
			workspace: stored.draft.workspace === stored.base.workspace ? nextSaved.workspace : stored.draft.workspace,
			scope: stored.draft.scope === stored.base.scope ? nextSaved.scope : stored.draft.scope,
			sandbox: stored.draft.sandbox === stored.base.sandbox ? nextSaved.sandbox : stored.draft.sandbox,
			minimalPrompt: stored.draft.minimalPrompt === stored.base.minimalPrompt ? nextSaved.minimalPrompt : stored.draft.minimalPrompt,
			includeDefaultCustomizations: stored.draft.includeDefaultCustomizations === stored.base.includeDefaultCustomizations ? nextSaved.includeDefaultCustomizations : stored.draft.includeDefaultCustomizations
		};
	}
	let sharedCatalog = EMPTY_MODELS;
	const catalogListeners = /* @__PURE__ */ new Set();
	const settingsDrafts = /* @__PURE__ */ new Map();
	function publishCatalog(next) {
		sharedCatalog = next;
		for (const listener of Array.from(catalogListeners)) try {
			listener();
		} catch {}
	}
	function useProviderSnapshot(options) {
		const skipAutoCheck = Boolean(options?.skipAutoCheck);
		const [snap, setSnap] = React.useState(() => provider.snapshot());
		React.useEffect(() => {
			setSnap(provider.snapshot());
			const unsub = provider.subscribe(() => {
				setSnap(provider.snapshot());
			});
			if (!skipAutoCheck && provider.snapshot().readiness === "checking") ensureChecked?.();
			return unsub;
		}, [skipAutoCheck]);
		return snap;
	}
	function useProviderDefaults() {
		const [defaults, setDefaults] = React.useState(() => getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS);
		React.useEffect(() => {
			setDefaults(getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS);
			if (!subscribeDefaults) return void 0;
			return subscribeDefaults(() => {
				setDefaults(getDefaults?.() ?? DEFAULT_PROVIDER_DEFAULTS);
			});
		}, []);
		return defaults;
	}
	function useModelsCatalog(agent, config, readiness) {
		const [catalog, setCatalog] = React.useState(() => sharedCatalog);
		const [loading, setLoading] = React.useState(false);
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
			models(toProbeAgent(agent, normalizeConfig(config))).then((result) => {
				if (cancelled) return;
				publishCatalog(result);
				setCatalog(result);
				setLoading(false);
			}).catch(() => {
				if (cancelled) return;
				setLoading(false);
			});
			return () => {
				cancelled = true;
			};
		}, [
			agent?.key,
			agent?.protection,
			readiness
		]);
		return {
			catalog,
			loading
		};
	}
	function useWorkspaceAgentsMd(workspace) {
		const [status, setStatus] = React.useState(null);
		const [checking, setChecking] = React.useState(false);
		const isInitialRef = React.useRef(true);
		React.useEffect(() => {
			if (!isValidWorkspace(workspace)) {
				isInitialRef.current = false;
				setChecking(false);
				setStatus({ status: "invalid" });
				return;
			}
			let cancelled = false;
			const runCheck = () => {
				setChecking(true);
				inspectWorkspaceAgentsMd(ctx.host, workspace).then((result) => {
					if (cancelled) return;
					setStatus(result);
					setChecking(false);
				}).catch(() => {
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
		return {
			status,
			checking
		};
	}
	function AgentsMdStatus({ status, checking, showPreview = false }) {
		if (status?.status === "invalid") return null;
		let message = null;
		if (checking && !status) message = "Checking workspace for AGENTS.md…";
		else if (status?.status === "found") message = `Found AGENTS.md (${status.bytes} B) — ${status.firstLine}`;
		else if (status?.status === "missing") message = `No AGENTS.md found in ${status.resolvedDir} (optional — add one to customize this agent's behavior).`;
		else if (status?.status === "directory-missing") message = "Directory does not exist yet (will be created on first turn, or create it with an AGENTS.md first).";
		else if (checking) message = "Checking workspace for AGENTS.md…";
		if (!message) return null;
		const previewBlock = showPreview && status?.status === "found" && status.preview ? /* @__PURE__ */ React.createElement("pre", { style: {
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
			overflowY: "auto"
		} }, status.preview) : null;
		return /* @__PURE__ */ React.createElement("div", {
			role: "status",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px",
				color: "var(--text-subtle, inherit)"
			}
		}, /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			alignItems: "center",
			gap: "6px",
			flexWrap: "wrap"
		} }, status?.status === "found" ? /* @__PURE__ */ React.createElement(UiBadge, { tone: "success" }, "AGENTS.md") : null, /* @__PURE__ */ React.createElement("span", null, message)), previewBlock ? /* @__PURE__ */ React.createElement(UiAccordion, {
			variant: "form",
			items: [{
				value: "agents-md-preview",
				title: "Preview AGENTS.md",
				content: previewBlock
			}]
		}) : null);
	}
	function CaretDownIcon({ size = 14 }) {
		return /* @__PURE__ */ React.createElement("svg", {
			width: size,
			height: size,
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: "1.6",
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": true,
			style: {
				flexShrink: 0,
				color: "var(--text-subtle, currentColor)"
			}
		}, /* @__PURE__ */ React.createElement("path", { d: "M4.5 6.5L8 10l3.5-3.5" }));
	}
	function CaretRightIcon({ size = 14 }) {
		return /* @__PURE__ */ React.createElement("svg", {
			width: size,
			height: size,
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: "1.6",
			strokeLinecap: "round",
			strokeLinejoin: "round",
			"aria-hidden": true,
			style: {
				flexShrink: 0,
				color: "var(--text-subtle, currentColor)"
			}
		}, /* @__PURE__ */ React.createElement("path", { d: "M6.5 4.5L10 8l-3.5 3.5" }));
	}
	function CheckMarkIcon({ visible }) {
		return /* @__PURE__ */ React.createElement("span", {
			"aria-hidden": true,
			style: {
				display: "inline-flex",
				width: "14px",
				height: "14px",
				alignItems: "center",
				justifyContent: "center",
				flexShrink: 0,
				opacity: visible ? 1 : 0
			}
		}, /* @__PURE__ */ React.createElement("svg", {
			width: 13,
			height: 13,
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			strokeWidth: "1.8",
			strokeLinecap: "round",
			strokeLinejoin: "round"
		}, /* @__PURE__ */ React.createElement("path", { d: "M3.5 8.5L6.5 11.5L12.5 5" })));
	}
	function ChevronDown() {
		return /* @__PURE__ */ React.createElement("span", {
			"aria-hidden": true,
			style: {
				position: "absolute",
				right: "10px",
				top: "50%",
				transform: "translateY(-50%)",
				pointerEvents: "none",
				display: "inline-flex"
			}
		}, /* @__PURE__ */ React.createElement(CaretDownIcon, { size: 14 }));
	}
	function UiButton(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Button === "function") return /* @__PURE__ */ React.createElement(ui.Button, props);
		return /* @__PURE__ */ React.createElement("button", {
			type: props.type ?? "button",
			form: props.form,
			disabled: Boolean(props.disabled || props.loading),
			onClick: props.onClick,
			title: props.title,
			"aria-label": props["aria-label"]
		}, props.children);
	}
	function UiInput(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Input === "function") return /* @__PURE__ */ React.createElement(ui.Input, props);
		return /* @__PURE__ */ React.createElement("input", {
			id: props.id,
			name: props.name,
			type: props.type ?? "text",
			value: props.value ?? "",
			placeholder: props.placeholder,
			disabled: props.disabled,
			readOnly: props.readOnly,
			maxLength: props.maxLength,
			"aria-label": props["aria-label"],
			onChange: (event) => {
				props.onValueChange?.(event.target.value);
			}
		});
	}
	function UiField(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Field === "function") return /* @__PURE__ */ React.createElement(ui.Field, props);
		return /* @__PURE__ */ React.createElement("div", {
			className: "buzz-field",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px"
			}
		}, /* @__PURE__ */ React.createElement("label", { className: "buzz-field-label" }, props.label, props.optional ? " (optional)" : null), props.children, props.description ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-description",
			style: { margin: 0 }
		}, props.description) : null, props.error ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-error",
			role: "alert",
			style: { margin: 0 }
		}, props.error) : null);
	}
	function UiSwitch(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Switch === "function") return /* @__PURE__ */ React.createElement(ui.Switch, props);
		const labelText = "label" in props ? props.label : void 0;
		const ariaLabel = "aria-label" in props ? props["aria-label"] : labelText;
		return /* @__PURE__ */ React.createElement("label", { style: {
			display: "inline-flex",
			alignItems: "center",
			gap: "8px",
			cursor: props.disabled ? "default" : "pointer"
		} }, /* @__PURE__ */ React.createElement("input", {
			id: props.id,
			name: props.name,
			type: "checkbox",
			role: "switch",
			"aria-checked": Boolean(props.checked),
			"aria-label": ariaLabel,
			checked: Boolean(props.checked),
			disabled: props.disabled,
			onChange: (event) => {
				props.onCheckedChange?.(event.target.checked);
			}
		}), labelText ? /* @__PURE__ */ React.createElement("span", null, labelText) : null);
	}
	function UiSettingsGroup({ layout = "form", children }) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.SettingsGroup === "function") return /* @__PURE__ */ React.createElement(ui.SettingsGroup, { layout }, children);
		return /* @__PURE__ */ React.createElement("div", {
			className: "buzz-settings-group",
			"data-layout": layout
		}, children);
	}
	function UiBadge(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Badge === "function") return /* @__PURE__ */ React.createElement(ui.Badge, props);
		return /* @__PURE__ */ React.createElement("span", {
			className: "buzz-badge",
			"data-tone": props.tone ?? "neutral",
			style: {
				display: "inline-flex",
				alignItems: "center",
				padding: "1px 6px",
				borderRadius: "var(--radius-capsule, 999px)",
				fontSize: "11px",
				fontWeight: 500,
				background: "var(--affordance-subtle, rgba(255, 255, 255, 0.08))",
				color: "var(--text-standard, inherit)"
			}
		}, props.children);
	}
	function UiAccordion({ items, variant = "form" }) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.Accordion === "function") return /* @__PURE__ */ React.createElement(ui.Accordion, {
			items,
			variant
		});
		return /* @__PURE__ */ React.createElement(React.Fragment, null, items.map((item) => /* @__PURE__ */ React.createElement("details", { key: item.value }, /* @__PURE__ */ React.createElement("summary", { style: {
			cursor: "pointer",
			userSelect: "none"
		} }, item.title), item.content)));
	}
	function UiPreferenceRow(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.PreferenceRow === "function") return /* @__PURE__ */ React.createElement(ui.PreferenceRow, props);
		return /* @__PURE__ */ React.createElement("div", {
			className: "buzz-preference-row",
			style: {
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: "var(--space-3, 12px)"
			}
		}, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, props.title), props.subtitle ? /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, props.subtitle) : null), props.trailing ? /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, props.trailing) : null);
	}
	function UiSwitchPreferenceRow(props) {
		const ui = readPluginUi(ctx);
		if (typeof ui?.SwitchPreferenceRow === "function") return /* @__PURE__ */ React.createElement(ui.SwitchPreferenceRow, props);
		return /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, props.label), props.description ? /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, props.description) : null), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			id: props.id,
			name: props.name,
			"aria-label": props["aria-label"] ?? props.label,
			checked: props.checked,
			disabled: props.disabled,
			onCheckedChange: props.onCheckedChange
		})));
	}
	function UiSelect({ ariaLabel, label, description, error, value, disabled, variant = "field", options, groups, onChange }) {
		const ui = readPluginUi(ctx);
		const resolvedLabel = label ?? ariaLabel;
		if (typeof ui?.Select === "function") return /* @__PURE__ */ React.createElement(ui.Select, {
			label: resolvedLabel,
			value,
			onValueChange: onChange,
			...groups ? { groups } : { options },
			variant,
			description,
			error,
			disabled
		});
		const compact = variant === "compact";
		const selectControl = /* @__PURE__ */ React.createElement("div", { style: {
			position: "relative",
			display: compact ? "inline-flex" : "flex",
			alignItems: "center",
			width: compact ? "auto" : "100%",
			maxWidth: "100%"
		} }, /* @__PURE__ */ React.createElement("select", {
			className: "buzz-select",
			"aria-label": resolvedLabel,
			value,
			disabled,
			onChange: (event) => {
				onChange(event.target.value);
			},
			style: {
				appearance: "none",
				WebkitAppearance: "none",
				width: compact ? "auto" : "100%",
				maxWidth: "100%",
				minHeight: compact ? "32px" : "36px",
				padding: compact ? "0 30px 0 12px" : "0 34px 0 12px",
				borderRadius: compact ? "var(--radius-capsule, 999px)" : "var(--radius-control, 8px)",
				border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.14))",
				background: compact ? "var(--affordance-subtle, rgba(255, 255, 255, 0.06))" : "var(--surface-inset, rgba(255, 255, 255, 0.04))",
				color: disabled ? "var(--text-unavailable, rgba(255, 255, 255, 0.4))" : "var(--text-standard, inherit)",
				font: "inherit",
				fontSize: "13px",
				lineHeight: 1.4,
				cursor: disabled ? "not-allowed" : "pointer",
				colorScheme: "dark light"
			}
		}, groups ? groups.map((group, groupIdx) => group.label ? /* @__PURE__ */ React.createElement("optgroup", {
			key: `${group.label}-${groupIdx}`,
			label: group.label
		}, group.options.map((opt) => /* @__PURE__ */ React.createElement("option", {
			key: opt.value,
			value: opt.value,
			disabled: opt.disabled
		}, opt.label))) : group.options.map((opt) => /* @__PURE__ */ React.createElement("option", {
			key: opt.value,
			value: opt.value,
			disabled: opt.disabled
		}, opt.label))) : (options ?? []).map((opt) => /* @__PURE__ */ React.createElement("option", {
			key: opt.value,
			value: opt.value,
			disabled: opt.disabled
		}, opt.label))), /* @__PURE__ */ React.createElement(ChevronDown, null));
		if (variant === "field" && label) return /* @__PURE__ */ React.createElement(UiField, {
			label,
			description,
			error
		}, selectControl);
		return selectControl;
	}
	function ReadinessHint({ snap, openSettings, compact = false }) {
		if (snap.readiness === "ready") return null;
		const title = snap.readiness === "checking" ? "Checking Antigravity…" : snap.attentionLabel || "Antigravity setup required";
		const description = snap.readiness === "checking" ? "Checking local agy installation and authentication…" : snap.attentionDescription || "Install the Antigravity CLI (agy) and sign in with agy or agy acp --login (or set GEMINI_API_KEY).";
		if (compact) return /* @__PURE__ */ React.createElement("div", {
			role: "status",
			style: {
				display: "flex",
				alignItems: "center",
				gap: "var(--space-2, 8px)",
				flexWrap: "wrap"
			}
		}, /* @__PURE__ */ React.createElement("span", { style: {
			fontSize: "13px",
			color: "var(--text-subtle, inherit)"
		} }, title), snap.readiness === "attention" && openSettings ? /* @__PURE__ */ React.createElement(UiButton, {
			variant: "subtle",
			size: "sm",
			onClick: openSettings
		}, "Set up Antigravity") : null);
		const actions = snap.readiness === "attention" ? /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			gap: "var(--space-2, 8px)",
			flexWrap: "wrap"
		} }, openSettings ? /* @__PURE__ */ React.createElement(UiButton, {
			variant: "subtle",
			size: "sm",
			onClick: openSettings
		}, "Antigravity setup") : null, /* @__PURE__ */ React.createElement(UiButton, {
			variant: "ghost",
			size: "sm",
			onClick: () => {
				provider.check();
			}
		}, "Recheck")) : void 0;
		const ui = readPluginUi(ctx);
		if (typeof ui?.EmptyState === "function") return /* @__PURE__ */ React.createElement(ui.EmptyState, {
			title,
			description,
			action: actions,
			level: 4
		});
		return /* @__PURE__ */ React.createElement("div", {
			role: "status",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-2, 8px)",
				padding: "var(--space-3, 12px) var(--space-4, 16px)",
				border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.12))",
				borderRadius: "var(--radius-container, 12px)"
			}
		}, /* @__PURE__ */ React.createElement("div", { style: {
			fontWeight: 600,
			fontSize: "13px"
		} }, title), /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-description",
			style: {
				margin: 0,
				color: "var(--text-subtle, inherit)",
				fontSize: "13px"
			}
		}, description), actions ?? null);
	}
	function ModelSelect({ catalog, loading, value, disabled, label, variant = "field", onSelect }) {
		const trimmed = value.trim();
		const defaultModel = catalog.models.find((m) => m.id === catalog.current) ?? catalog.models[0];
		const defaultLabel = defaultModel ? `${defaultModel.label} · Default` : loading ? "Loading models…" : "Default";
		const hasCustomValue = trimmed.length > 0 && !catalog.models.some((m) => m.id === trimmed);
		const leadingOptions = [{
			value: "",
			label: defaultLabel
		}, ...hasCustomValue ? [{
			value: trimmed,
			label: trimmed
		}] : []];
		const families = groupModelsByFamily(catalog.models);
		const groups = families.length > 1 ? [{
			label: "",
			options: leadingOptions
		}, ...families.map(([familyName, familyModels]) => ({
			label: familyName,
			separator: true,
			options: familyModels.map((m) => ({
				value: m.id,
				label: m.label
			}))
		}))] : void 0;
		const flatOptions = [...leadingOptions, ...catalog.models.map((m) => ({
			value: m.id,
			label: m.label
		}))];
		return /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: label ?? "Model",
			label,
			value: trimmed,
			disabled,
			variant,
			...groups ? { groups } : { options: flatOptions },
			onChange: onSelect
		});
	}
	function ThinkingSelect({ catalog, selectedModelId, value, disabled, label, variant = "field", onSelect }) {
		const routeSelected = isRouteModel(selectedModelId);
		const selectedModel = routeSelected ? void 0 : findSelectedModel(catalog, selectedModelId);
		const efforts = selectedModel?.efforts ?? [];
		const trimmed = value.trim();
		const effectiveValue = !routeSelected && efforts.some((e) => e.id === trimmed) ? trimmed : "";
		const defaultEffort = selectedModel?.effort ? efforts.find((e) => e.id === selectedModel.effort) : void 0;
		const options = [{
			value: "",
			label: routeSelected ? "Automatic" : efforts.length === 0 ? selectedModel ? "Automatic" : "Default" : defaultEffort ? `${defaultEffort.label} · Default` : "Automatic"
		}, ...efforts.map((effort) => ({
			value: effort.id,
			label: effort.label
		}))];
		return /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: label ?? "Thinking level",
			label,
			value: effectiveValue,
			disabled: Boolean(disabled || routeSelected || efforts.length === 0),
			variant,
			options,
			onChange: onSelect
		});
	}
	function CreateModel(props) {
		const config = readEditableConfig(props.config);
		const snap = useProviderSnapshot();
		const { catalog, loading } = useModelsCatalog(props.agent, config, snap.readiness);
		const ready = snap.readiness === "ready" || snap.readiness !== "attention" && catalog.models.length > 0;
		React.useEffect(() => {
			props.onReadyChange?.(ready);
		}, [ready]);
		const handleModelChange = (nextModelId) => {
			const nextEffort = resolveEffortAfterModelChange(catalog, nextModelId, config.effort);
			props.onChange({
				...config,
				model: nextModelId,
				effort: nextEffort
			});
		};
		const handleEffortChange = (nextEffortId) => {
			props.onChange({
				...config,
				effort: nextEffortId
			});
		};
		if (snap.readiness === "attention" && catalog.models.length === 0) return /* @__PURE__ */ React.createElement("div", { "data-buzz-ui": "" }, /* @__PURE__ */ React.createElement(ReadinessHint, {
			snap,
			openSettings: props.openSettings,
			compact: true
		}));
		return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				display: "flex",
				alignItems: "center",
				gap: "var(--space-2, 8px)",
				flexWrap: "wrap"
			}
		}, /* @__PURE__ */ React.createElement(ModelSelect, {
			catalog,
			loading,
			value: config.model,
			disabled: props.disabled,
			variant: "compact",
			onSelect: handleModelChange
		}), props.showEffort ? /* @__PURE__ */ React.createElement(ThinkingSelect, {
			catalog,
			selectedModelId: config.model,
			value: config.effort,
			disabled: props.disabled,
			variant: "compact",
			onSelect: handleEffortChange
		}) : null);
	}
	function CreateThinking(props) {
		const config = readEditableConfig(props.config);
		const snap = useProviderSnapshot();
		const { catalog } = useModelsCatalog(props.agent, config, snap.readiness);
		return /* @__PURE__ */ React.createElement("div", { "data-buzz-ui": "" }, /* @__PURE__ */ React.createElement(ThinkingSelect, {
			catalog,
			selectedModelId: config.model,
			value: config.effort,
			disabled: props.disabled,
			variant: "compact",
			onSelect: (nextEffortId) => {
				props.onChange({
					...config,
					effort: nextEffortId
				});
			}
		}));
	}
	function CreateConfiguration({ harnessControl, rowsOnly, onReadyChange, agent, ...rest }) {
		const config = readEditableConfig(rest.config);
		const snap = useProviderSnapshot();
		const { catalog } = useModelsCatalog(agent, config, snap.readiness);
		const ready = snap.readiness === "ready" || snap.readiness !== "attention" && catalog.models.length > 0;
		React.useEffect(() => {
			onReadyChange?.(ready);
		}, [ready]);
		const rows = /* @__PURE__ */ React.createElement(React.Fragment, null, harnessControl, /* @__PURE__ */ React.createElement(UiPreferenceRow, {
			title: "Model",
			trailing: /* @__PURE__ */ React.createElement(CreateModel, {
				...rest,
				...agent ? { agent } : {},
				showEffort: false,
				onReadyChange: void 0
			})
		}), /* @__PURE__ */ React.createElement(UiPreferenceRow, {
			title: "Thinking",
			trailing: /* @__PURE__ */ React.createElement(CreateThinking, {
				...rest,
				...agent ? { agent } : {},
				onReadyChange: void 0
			})
		}));
		if (rowsOnly) return rows;
		return /* @__PURE__ */ React.createElement(UiSettingsGroup, { layout: "rows" }, rows);
	}
	function Create(props) {
		const config = readEditableConfig(props.config);
		const snap = useProviderSnapshot();
		const workspaceValid = isValidWorkspace(config.workspace);
		const agentsMd = useWorkspaceAgentsMd(config.workspace);
		return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-3, 12px)"
			}
		}, /* @__PURE__ */ React.createElement(ReadinessHint, {
			snap,
			openSettings: props.openSettings
		}), /* @__PURE__ */ React.createElement(UiField, {
			label: "Workspace directory (pwd)",
			description: "Each agent runs agy acp inside its own folder and automatically loads <pwd>/AGENTS.md.",
			error: workspaceValid ? void 0 : WORKSPACE_ERROR_TEXT
		}, /* @__PURE__ */ React.createElement(UiInput, {
			name: "workspace",
			"aria-label": "Workspace directory (pwd)",
			value: config.workspace,
			placeholder: DEFAULT_CONFIG.workspace,
			disabled: props.disabled,
			onValueChange: (value) => {
				props.onChange({
					...config,
					workspace: value
				});
			}
		}), /* @__PURE__ */ React.createElement(AgentsMdStatus, {
			status: agentsMd.status,
			checking: agentsMd.checking,
			showPreview: false
		})), /* @__PURE__ */ React.createElement(UiSettingsGroup, { layout: "rows" }, /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "minimal-prompt",
			label: "Minimal Buzz prompt",
			description: MINIMAL_PROMPT_DESCRIPTION,
			checked: config.minimalPrompt,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					minimalPrompt: checked
				});
			}
		}), /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "skip-default-customizations",
			label: "Skip default agy customizations",
			description: SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION,
			checked: !config.includeDefaultCustomizations,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					includeDefaultCustomizations: !checked
				});
			}
		}), /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "sandbox",
			label: "Sandbox (--sandbox)",
			description: SANDBOX_DESCRIPTION,
			checked: config.sandbox,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					sandbox: checked
				});
			}
		})), /* @__PURE__ */ React.createElement(UiField, {
			label: "Instructions",
			optional: true
		}, /* @__PURE__ */ React.createElement("textarea", {
			className: "buzz-textarea",
			"aria-label": "Instructions",
			rows: 4,
			value: config.instructions,
			disabled: props.disabled,
			placeholder: "Optional instructions appended alongside <pwd>/AGENTS.md.",
			style: {
				width: "100%",
				resize: "vertical"
			},
			onChange: (event) => {
				props.onChange({
					...config,
					instructions: event.target.value
				});
			}
		})));
	}
	function SettingsTab(props) {
		const { agent, save, settingsHost, settingsSection } = props;
		const savedConfig = normalizeConfig(agent.config);
		const snap = useProviderSnapshot({ skipAutoCheck: Boolean(agent.protection) });
		const [draft, setDraft] = React.useState(() => {
			const stored = settingsDrafts.get(agent.key);
			if (!stored) return savedConfig;
			return reconcileDraftWithSaved(stored, savedConfig);
		});
		const [saving, setSaving] = React.useState(false);
		const [saveError, setSaveError] = React.useState(null);
		React.useEffect(() => {
			let entry = settingsDrafts.get(agent.key);
			if (entry) {
				if (entry.expireTimer !== void 0) {
					clearTimeout(entry.expireTimer);
					entry.expireTimer = void 0;
				}
				entry.activeMounts += 1;
			} else {
				entry = {
					base: savedConfig,
					draft: savedConfig,
					activeMounts: 1
				};
				settingsDrafts.set(agent.key, entry);
			}
			return () => {
				const current = settingsDrafts.get(agent.key);
				if (!current) return;
				current.activeMounts = Math.max(0, current.activeMounts - 1);
				if (current.activeMounts === 0) {
					if (configsEqual(current.draft, current.base)) {
						if (current.expireTimer !== void 0) clearTimeout(current.expireTimer);
						settingsDrafts.delete(agent.key);
						return;
					}
					if (current.expireTimer !== void 0) clearTimeout(current.expireTimer);
					current.expireTimer = setTimeout(() => {
						const latest = settingsDrafts.get(agent.key);
						if (latest === current && latest.activeMounts === 0) settingsDrafts.delete(agent.key);
					}, SETTINGS_DRAFT_EXPIRE_MS);
					if (typeof current.expireTimer === "object" && "unref" in current.expireTimer) current.expireTimer.unref?.();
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
			} else setDraft(savedConfig);
		}, [
			agent.key,
			savedConfig.model,
			savedConfig.effort,
			savedConfig.instructions,
			savedConfig.workspace,
			savedConfig.scope,
			savedConfig.sandbox,
			savedConfig.minimalPrompt,
			savedConfig.includeDefaultCustomizations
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
		const updateDraft = (patch) => {
			setSaveError(null);
			setDraft((prev) => {
				const next = {
					...prev,
					...patch
				};
				const existing = settingsDrafts.get(agent.key);
				if (existing) {
					if (existing.expireTimer !== void 0) {
						clearTimeout(existing.expireTimer);
						existing.expireTimer = void 0;
					}
					existing.base = savedConfig;
					existing.draft = next;
				} else settingsDrafts.set(agent.key, {
					base: savedConfig,
					draft: next,
					activeMounts: 1
				});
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
		const handleSave = async (event) => {
			event?.preventDefault?.();
			if (!isValidWorkspace(draft.workspace)) {
				setSaveError(WORKSPACE_ERROR_TEXT);
				return;
			}
			const nextToSave = normalizeConfig(draft);
			const runtimeChanged = nextToSave.sandbox !== savedConfig.sandbox || nextToSave.workspace !== savedConfig.workspace || nextToSave.includeDefaultCustomizations !== savedConfig.includeDefaultCustomizations || nextToSave.minimalPrompt !== savedConfig.minimalPrompt;
			setSaving(true);
			setSaveError(null);
			try {
				if (typeof settingsHost?.pendingSave === "function") await settingsHost.pendingSave(nextToSave);
				else await save(nextToSave);
				const existing = settingsDrafts.get(agent.key);
				if (existing) {
					existing.base = nextToSave;
					existing.draft = nextToSave;
				}
				setDraft(nextToSave);
				if (runtimeChanged) await onRuntimeConfigChanged(agent.key, {
					sandbox: nextToSave.sandbox,
					workspace: nextToSave.workspace,
					includeDefaultCustomizations: nextToSave.includeDefaultCustomizations,
					minimalPrompt: nextToSave.minimalPrompt
				});
			} catch (err) {
				setSaveError(err instanceof Error ? err.message : String(err));
			} finally {
				setSaving(false);
			}
		};
		const showIdentity = settingsSection === void 0 || settingsSection === "identity";
		const showRuntime = settingsSection === void 0 || settingsSection === "runtime";
		const HostSaveButton = ctx.agents?.ui?.SaveButton;
		return /* @__PURE__ */ React.createElement("form", {
			id: formId,
			"data-buzz-ui": "",
			onSubmit: handleSave,
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-4, 16px)"
			}
		}, agent.protection ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-error",
			role: "alert",
			style: { margin: 0 }
		}, PROTECTION_UNAVAILABLE) : /* @__PURE__ */ React.createElement(ReadinessHint, { snap }), showIdentity ? /* @__PURE__ */ React.createElement(UiSettingsGroup, { layout: "form" }, settingsHost?.typeControl ? settingsHost.typeControl(dirty) : null, /* @__PURE__ */ React.createElement(ModelSelect, {
			label: "Model",
			catalog,
			loading: modelsLoading,
			value: draft.model,
			disabled: saving,
			onSelect: (nextModelId) => {
				const nextEffort = resolveEffortAfterModelChange(catalog, nextModelId, draft.effort);
				updateDraft({
					model: nextModelId,
					effort: nextEffort
				});
			}
		}), /* @__PURE__ */ React.createElement(ThinkingSelect, {
			label: "Thinking",
			catalog,
			selectedModelId: draft.model,
			value: draft.effort,
			disabled: saving,
			onSelect: (nextEffortId) => {
				updateDraft({ effort: nextEffortId });
			}
		}), /* @__PURE__ */ React.createElement(UiField, {
			label: "Instructions",
			optional: true,
			description: "System instructions appended on every Turn alongside <pwd>/AGENTS.md."
		}, /* @__PURE__ */ React.createElement("textarea", {
			className: "buzz-textarea",
			"aria-label": "Instructions",
			rows: 5,
			value: draft.instructions,
			disabled: saving,
			placeholder: "Optional instructions for this agent...",
			style: {
				width: "100%",
				resize: "vertical"
			},
			onChange: (event) => {
				updateDraft({ instructions: event.target.value });
			}
		}))) : null, showRuntime ? /* @__PURE__ */ React.createElement(UiSettingsGroup, { layout: "form" }, /* @__PURE__ */ React.createElement(UiField, {
			label: "Workspace directory (pwd)",
			description: "Local working directory for agy acp (absolute path or ~/...). Changing it starts fresh sessions tied to that directory's AGENTS.md.",
			error: workspaceValid ? void 0 : WORKSPACE_ERROR_TEXT
		}, /* @__PURE__ */ React.createElement(UiInput, {
			name: "workspace",
			"aria-label": "Workspace directory (pwd)",
			value: draft.workspace,
			placeholder: DEFAULT_CONFIG.workspace,
			disabled: saving,
			onValueChange: (value) => {
				updateDraft({ workspace: value });
			}
		}), /* @__PURE__ */ React.createElement(AgentsMdStatus, {
			status: agentsMd.status,
			checking: agentsMd.checking,
			showPreview: true
		})), /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: "Session scope",
			label: "Session scope",
			description: "Determines whether each thread or each channel keeps its own Antigravity ACP session.",
			value: draft.scope,
			disabled: saving,
			options: [{
				value: "thread",
				label: "One session per thread"
			}, {
				value: "channel",
				label: "One session per channel"
			}],
			onChange: (value) => {
				updateDraft({ scope: value === "channel" ? "channel" : "thread" });
			}
		}), /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "minimal-prompt",
			label: "Minimal Buzz prompt",
			description: MINIMAL_PROMPT_DESCRIPTION,
			checked: draft.minimalPrompt,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ minimalPrompt: checked });
			}
		}), /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "skip-default-customizations",
			label: "Skip default agy customizations",
			description: SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION,
			checked: !draft.includeDefaultCustomizations,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ includeDefaultCustomizations: !checked });
			}
		}), /* @__PURE__ */ React.createElement(UiSwitchPreferenceRow, {
			name: "sandbox",
			label: "Sandbox (--sandbox)",
			description: SANDBOX_DESCRIPTION,
			checked: draft.sandbox,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ sandbox: checked });
			}
		}), fullAccess ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-description",
			role: "status",
			style: { margin: 0 }
		}, FULL_ACCESS_NOTICE) : null) : null, saveError ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-error",
			role: "alert",
			style: { margin: 0 }
		}, saveError) : null, HostSaveButton ? /* @__PURE__ */ React.createElement(React.Fragment, null, dirty ? /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			justifyContent: "flex-end"
		} }, /* @__PURE__ */ React.createElement(UiButton, {
			variant: "subtle",
			type: "button",
			disabled: saving,
			onClick: handleReset
		}, "Reset")) : null, /* @__PURE__ */ React.createElement(HostSaveButton, {
			form: formId,
			saving,
			disabled: !canSave,
			dirty: dirtyForSave
		})) : /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			justifyContent: "flex-end",
			gap: "var(--space-2, 8px)"
		} }, /* @__PURE__ */ React.createElement(UiButton, {
			variant: "subtle",
			type: "button",
			disabled: !dirty || saving,
			onClick: handleReset
		}, "Reset"), /* @__PURE__ */ React.createElement(UiButton, {
			variant: "prominent",
			type: "submit",
			loading: saving,
			disabled: !canSave
		}, "Save")));
	}
	function ProviderDefaultControl({ onConfigure }) {
		const snap = useProviderSnapshot();
		const defaults = useProviderDefaults();
		const { catalog, loading } = useModelsCatalog(void 0, DEFAULT_CONFIG, snap.readiness);
		const [open, setOpen] = React.useState(false);
		const [activeFamily, setActiveFamily] = React.useState(null);
		const [activeModelId, setActiveModelId] = React.useState(null);
		const [hoveredRow, setHoveredRow] = React.useState(null);
		const [saveError, setSaveError] = React.useState("");
		const [anchorRect, setAnchorRect] = React.useState(null);
		const containerRef = React.useRef(null);
		const triggerRef = React.useRef(null);
		const families = groupModelsByFamily(catalog.models);
		const selectedModel = findSelectedModel(catalog, defaults.model);
		const modelText = loading && catalog.models.length === 0 ? "Loading…" : selectedModel?.label || defaults.model || "Default";
		const suffixText = !(loading && catalog.models.length === 0) && defaultsEqual(defaults, DEFAULT_PROVIDER_DEFAULTS) && selectedModel ? "· Default" : "";
		const effortObj = defaults.effort ? selectedModel?.efforts.find((e) => e.id === defaults.effort) : void 0;
		const effortText = loading && catalog.models.length === 0 ? "" : effortObj?.label || (defaults.effort ? defaults.effort : "Automatic");
		const closeMenu = () => {
			setOpen(false);
			setActiveFamily(null);
			setActiveModelId(null);
			setHoveredRow(null);
		};
		const persist = (next) => {
			closeMenu();
			if (!saveDefaults) return;
			saveDefaults(next).then(() => setSaveError(""), (err) => setSaveError(err instanceof Error ? err.message : String(err)));
		};
		const updateAnchorRect = () => {
			const rect = triggerRef.current?.getBoundingClientRect?.();
			if (rect) setAnchorRect({
				top: rect.top,
				bottom: rect.bottom,
				left: rect.left,
				right: rect.right
			});
		};
		const activeFamilyModels = activeFamily ? families.find(([name]) => name === activeFamily)?.[1] ?? [] : [];
		React.useEffect(() => {
			if (!open) return void 0;
			if (typeof document === "undefined") return void 0;
			const onPointerDown = (event) => {
				const target = event.target;
				if (target && containerRef.current && containerRef.current.contains(target)) return;
				closeMenu();
			};
			const topRows = [
				...families.map(([familyName]) => ({
					id: `family:${familyName}`,
					family: familyName
				})),
				{
					id: "action:reset",
					family: null
				},
				{
					id: "action:configure",
					family: null
				}
			];
			const onKeyDown = (event) => {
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
					const nextIndex = currentIndex === -1 ? event.key === "ArrowDown" ? 0 : topRows.length - 1 : (currentIndex + step + topRows.length) % topRows.length;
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
						if (activeFamily) setHoveredRow(`family:${activeFamily}`);
					} else if (activeFamily) {
						event.preventDefault();
						setHoveredRow(`family:${activeFamily}`);
						setActiveFamily(null);
					}
				}
			};
			document.addEventListener("mousedown", onPointerDown, true);
			document.addEventListener("keydown", onKeyDown, true);
			if (typeof window !== "undefined") window.addEventListener("resize", updateAnchorRect);
			document.addEventListener("scroll", updateAnchorRect, true);
			return () => {
				document.removeEventListener("mousedown", onPointerDown, true);
				document.removeEventListener("keydown", onKeyDown, true);
				if (typeof window !== "undefined") window.removeEventListener("resize", updateAnchorRect);
				document.removeEventListener("scroll", updateAnchorRect, true);
			};
		}, [
			open,
			hoveredRow,
			activeFamily,
			activeModelId,
			families.length,
			activeFamilyModels.length
		]);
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
		const activeModel = activeModelId ? activeFamilyModels.find((m) => m.id === activeModelId) ?? null : null;
		const hostUi = readPluginUi(ctx);
		const HostMenu = typeof hostUi?.Menu === "function" && hostUi.menuItemKinds === true ? hostUi.Menu : void 0;
		if (HostMenu) {
			const menuItems = [
				...families.map(([familyName, familyModels]) => ({
					kind: "submenu",
					label: familyName,
					items: familyModels.map((model) => {
						if (model.efforts.length > 0) {
							const currentRadioValue = defaults.model === model.id ? defaults.effort : "__unselected__";
							return {
								kind: "submenu",
								label: model.label,
								items: [{
									kind: "radio",
									"aria-label": `${model.label} thinking`,
									value: currentRadioValue,
									onValueChange: (effortValue) => {
										persist({
											model: model.id,
											effort: effortValue
										});
									},
									options: [{
										value: "",
										label: "Automatic"
									}, ...model.efforts.map((level) => ({
										value: level.id,
										label: level.label
									}))]
								}]
							};
						}
						return {
							kind: "action",
							label: model.label,
							onSelect: () => {
								persist({
									model: model.id,
									effort: ""
								});
							}
						};
					})
				})),
				...families.length > 0 ? [{ kind: "separator" }] : [],
				{
					kind: "action",
					label: "Use Antigravity default",
					onSelect: () => persist(DEFAULT_PROVIDER_DEFAULTS)
				},
				{
					kind: "action",
					label: "Edit configuration",
					onSelect: () => onConfigure()
				}
			];
			const triggerLabel = [
				modelText,
				suffixText,
				effortText
			].filter(Boolean).join(" ");
			return /* @__PURE__ */ React.createElement("div", {
				"data-buzz-ui": "",
				style: {
					display: "inline-flex",
					alignItems: "center",
					gap: "var(--space-2, 8px)"
				}
			}, /* @__PURE__ */ React.createElement(HostMenu, {
				label: triggerLabel,
				"aria-label": `Antigravity default model: ${modelText}${suffixText ? ` ${suffixText}` : ""}${effortText ? `, ${effortText}` : ""}`,
				align: "end",
				items: menuItems
			}), saveError ? /* @__PURE__ */ React.createElement("span", {
				role: "alert",
				className: "buzz-field-error"
			}, saveError) : null);
		}
		const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
		const vh = typeof window !== "undefined" ? window.innerHeight : 800;
		const popupWidth = 220;
		const subWidth = 210;
		const effortWidth = 170;
		const baseTop = anchorRect ? Math.min(anchorRect.bottom + 6, Math.max(16, vh - 220)) : 40;
		const level1Left = anchorRect ? Math.max(12, Math.min(anchorRect.right - popupWidth, vw - popupWidth - 12)) : 0;
		const level2Left = level1Left + popupWidth + subWidth + 16 <= vw ? level1Left + popupWidth + 4 : Math.max(12, level1Left - subWidth - 4);
		const level3Left = level2Left + subWidth + effortWidth + 16 <= vw ? level2Left + subWidth + 4 : Math.max(12, level2Left - effortWidth - 4);
		const popupBaseStyle = (left, width, zOffset) => ({
			position: anchorRect ? "fixed" : "absolute",
			top: `${baseTop}px`,
			left: `${left}px`,
			width: `${width}px`,
			maxHeight: `${Math.max(200, vh - baseTop - 20)}px`,
			overflowY: "auto",
			zIndex: `calc(var(--layer-popover, 1000) + ${zOffset})`,
			padding: "4px",
			borderRadius: "var(--radius-panel, 12px)",
			border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.14))",
			background: "var(--surface-popover, #242424)",
			boxShadow: "var(--shadow-md, 0 10px 30px rgba(0, 0, 0, 0.45))",
			color: "var(--text-standard, inherit)",
			display: "flex",
			flexDirection: "column",
			gap: "2px"
		});
		const rowStyle = (highlighted) => ({
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: "8px",
			width: "100%",
			minHeight: "34px",
			padding: "6px 10px",
			border: 0,
			borderRadius: "var(--radius-control, 8px)",
			background: highlighted ? "var(--interaction-row-hover, rgba(255, 255, 255, 0.08))" : "transparent",
			color: "var(--text-standard, inherit)",
			font: "inherit",
			fontSize: "13px",
			textAlign: "left",
			cursor: "pointer"
		});
		return /* @__PURE__ */ React.createElement("div", {
			ref: containerRef,
			"data-buzz-ui": "",
			style: {
				position: "relative",
				display: "inline-flex",
				alignItems: "center",
				gap: "var(--space-2, 8px)"
			}
		}, /* @__PURE__ */ React.createElement("button", {
			ref: triggerRef,
			type: "button",
			className: "buzz-button",
			"data-variant": "outline",
			"data-size": "sm",
			"aria-haspopup": "menu",
			"aria-expanded": open,
			"aria-label": `Antigravity default model: ${modelText}${suffixText ? ` ${suffixText}` : ""}${effortText ? `, ${effortText}` : ""}`,
			onClick: toggleMenu,
			style: {
				display: "inline-flex",
				alignItems: "center",
				gap: "6px",
				minHeight: "32px",
				padding: "0 10px 0 12px",
				borderRadius: "var(--radius-capsule, 999px)",
				border: "1px solid var(--border-standard, rgba(255, 255, 255, 0.16))",
				background: open ? "var(--affordance-subtle-hover, rgba(255, 255, 255, 0.1))" : "var(--affordance-subtle, rgba(255, 255, 255, 0.05))",
				color: "var(--text-standard, inherit)",
				font: "inherit",
				fontSize: "13px",
				cursor: "pointer",
				whiteSpace: "nowrap"
			}
		}, /* @__PURE__ */ React.createElement("span", { style: { fontWeight: 500 } }, modelText), suffixText ? /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-subtle, rgba(255, 255, 255, 0.55))" } }, suffixText) : null, effortText ? /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-subtle, rgba(255, 255, 255, 0.55))" } }, effortText) : null, /* @__PURE__ */ React.createElement(CaretDownIcon, { size: 14 })), open ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", {
			role: "menu",
			"aria-label": "Antigravity default model",
			className: "buzz-menu-popup",
			style: popupBaseStyle(level1Left, popupWidth, 10)
		}, families.map(([familyName]) => {
			const rowId = `family:${familyName}`;
			const isSelectedFamily = Boolean(defaults.model) && selectedModel !== void 0 && modelFamilyOf(selectedModel) === familyName;
			return /* @__PURE__ */ React.createElement("button", {
				key: familyName,
				type: "button",
				role: "menuitem",
				"aria-haspopup": "menu",
				"aria-expanded": activeFamily === familyName,
				className: "buzz-menu-item",
				style: rowStyle(hoveredRow === rowId || activeFamily === familyName),
				onMouseEnter: () => {
					setHoveredRow(rowId);
					setActiveFamily(familyName);
					setActiveModelId(null);
				},
				onClick: () => {
					setActiveFamily(familyName);
					setActiveModelId(null);
				}
			}, /* @__PURE__ */ React.createElement("span", { style: {
				display: "inline-flex",
				alignItems: "center",
				gap: "6px"
			} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: isSelectedFamily }), /* @__PURE__ */ React.createElement("span", null, familyName)), /* @__PURE__ */ React.createElement(CaretRightIcon, { size: 14 }));
		}), families.length > 0 ? /* @__PURE__ */ React.createElement("div", {
			role: "separator",
			style: {
				height: "1px",
				margin: "4px 6px",
				background: "var(--border-standard, rgba(255, 255, 255, 0.12))"
			}
		}) : null, /* @__PURE__ */ React.createElement("button", {
			type: "button",
			role: "menuitem",
			className: "buzz-menu-item",
			style: rowStyle(hoveredRow === "action:reset"),
			onMouseEnter: () => {
				setHoveredRow("action:reset");
				setActiveFamily(null);
				setActiveModelId(null);
			},
			onClick: () => persist(DEFAULT_PROVIDER_DEFAULTS)
		}, /* @__PURE__ */ React.createElement("span", { style: {
			display: "inline-flex",
			alignItems: "center",
			gap: "6px"
		} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: defaultsEqual(defaults, DEFAULT_PROVIDER_DEFAULTS) }), /* @__PURE__ */ React.createElement("span", null, "Use Antigravity default"))), /* @__PURE__ */ React.createElement("button", {
			type: "button",
			role: "menuitem",
			className: "buzz-menu-item",
			style: rowStyle(hoveredRow === "action:configure"),
			onMouseEnter: () => {
				setHoveredRow("action:configure");
				setActiveFamily(null);
				setActiveModelId(null);
			},
			onClick: () => {
				closeMenu();
				onConfigure();
			}
		}, /* @__PURE__ */ React.createElement("span", { style: {
			display: "inline-flex",
			alignItems: "center",
			gap: "6px"
		} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: false }), /* @__PURE__ */ React.createElement("span", null, "Edit configuration")))), activeFamily && activeFamilyModels.length > 0 ? /* @__PURE__ */ React.createElement("div", {
			role: "menu",
			"aria-label": `${activeFamily} models`,
			className: "buzz-menu-popup",
			style: popupBaseStyle(level2Left, subWidth, 11)
		}, activeFamilyModels.map((model) => {
			const rowId = `model:${model.id}`;
			const hasEfforts = model.efforts.length > 0;
			const isCurrentModel = defaults.model === model.id;
			return /* @__PURE__ */ React.createElement("button", {
				key: model.id,
				type: "button",
				role: "menuitem",
				"aria-haspopup": hasEfforts ? "menu" : void 0,
				"aria-expanded": hasEfforts ? activeModelId === model.id : void 0,
				className: "buzz-menu-item",
				style: rowStyle(hoveredRow === rowId || activeModelId === model.id),
				onMouseEnter: () => {
					setHoveredRow(rowId);
					setActiveModelId(hasEfforts ? model.id : null);
				},
				onClick: () => {
					const nextEffort = resolveEffortAfterModelChange(catalog, model.id, defaults.effort);
					persist({
						model: model.id,
						effort: nextEffort
					});
				}
			}, /* @__PURE__ */ React.createElement("span", { style: {
				display: "inline-flex",
				alignItems: "center",
				gap: "6px"
			} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: isCurrentModel }), /* @__PURE__ */ React.createElement("span", null, model.label)), hasEfforts ? /* @__PURE__ */ React.createElement(CaretRightIcon, { size: 14 }) : null);
		})) : null, activeModel && activeModel.efforts.length > 0 ? /* @__PURE__ */ React.createElement("div", {
			role: "menu",
			"aria-label": `${activeModel.label} thinking`,
			className: "buzz-menu-popup",
			style: popupBaseStyle(level3Left, effortWidth, 12)
		}, [{
			id: "",
			label: "Automatic"
		}, ...activeModel.efforts].map((level) => {
			const rowId = `effort:${activeModel.id}:${level.id}`;
			const isCurrentEffort = defaults.model === activeModel.id && defaults.effort === level.id;
			return /* @__PURE__ */ React.createElement("button", {
				key: level.id || "__auto__",
				type: "button",
				role: "menuitem",
				className: "buzz-menu-item",
				style: rowStyle(hoveredRow === rowId),
				onMouseEnter: () => setHoveredRow(rowId),
				onClick: () => persist({
					model: activeModel.id,
					effort: level.id
				})
			}, /* @__PURE__ */ React.createElement("span", { style: {
				display: "inline-flex",
				alignItems: "center",
				gap: "6px"
			} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: isCurrentEffort }), /* @__PURE__ */ React.createElement("span", null, level.label)));
		})) : null) : null, saveError ? /* @__PURE__ */ React.createElement("span", {
			role: "alert",
			className: "buzz-field-error"
		}, saveError) : null);
	}
	function ProviderDialogBody({ onClose }) {
		const snap = useProviderSnapshot();
		const savedDefaults = useProviderDefaults();
		const version = getVersionText?.() ?? null;
		const { catalog, loading: modelsLoading } = useModelsCatalog(void 0, DEFAULT_CONFIG, snap.readiness);
		const [draft, setDraft] = React.useState(() => savedDefaults);
		const [saving, setSaving] = React.useState(false);
		const [saveError, setSaveError] = React.useState("");
		React.useEffect(() => {
			setDraft(savedDefaults);
		}, [savedDefaults.model, savedDefaults.effort]);
		const ready = snap.readiness === "ready";
		const checking = snap.readiness === "checking";
		const dirty = !defaultsEqual(draft, savedDefaults);
		const handleSaveDefaults = async (event) => {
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
		const statusHeading = checking ? "Checking Antigravity…" : snap.attentionLabel || "Antigravity setup required";
		const statusDetail = snap.attentionDescription || "Install the Google Antigravity CLI (agy) on your PATH, then sign in with agy or agy acp --login (or launch Buzz with GEMINI_API_KEY).";
		return /* @__PURE__ */ React.createElement("div", {
			"data-buzz-ui": "",
			style: {
				display: "flex",
				flexDirection: "column",
				justifyContent: "space-between",
				minHeight: "100%",
				gap: "var(--space-6, 24px)"
			}
		}, ready ? /* @__PURE__ */ React.createElement("form", {
			id: "antigravity-provider-defaults-form",
			onSubmit: handleSaveDefaults,
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-4, 16px)"
			}
		}, /* @__PURE__ */ React.createElement(ModelSelect, {
			label: "Default model",
			catalog,
			loading: modelsLoading,
			value: draft.model,
			disabled: saving,
			onSelect: (nextModelId) => {
				const nextEffort = resolveEffortAfterModelChange(catalog, nextModelId, draft.effort);
				setDraft({
					model: nextModelId,
					effort: nextEffort
				});
			}
		}), /* @__PURE__ */ React.createElement(ThinkingSelect, {
			label: "Default thinking",
			catalog,
			selectedModelId: draft.model,
			value: draft.effort,
			disabled: saving,
			onSelect: (nextEffortId) => {
				setDraft({
					...draft,
					effort: nextEffortId
				});
			}
		}), /* @__PURE__ */ React.createElement("div", {
			role: "status",
			style: {
				display: "flex",
				alignItems: "center",
				gap: "var(--space-2, 8px)",
				flexWrap: "wrap",
				fontSize: "13px",
				color: "var(--text-subtle, inherit)"
			}
		}, /* @__PURE__ */ React.createElement(UiBadge, { tone: "success" }, "Ready"), /* @__PURE__ */ React.createElement("span", null, `Antigravity CLI${version ? ` ${version}` : ""} · Ready. Reuses your local agy sign-in (never stores API keys).`)), saveError ? /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			className: "buzz-field-error",
			style: { margin: 0 }
		}, saveError) : null) : /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-3, 12px)"
		} }, /* @__PURE__ */ React.createElement("div", {
			role: snap.readiness === "attention" ? "alert" : "status",
			style: {
				display: "flex",
				alignItems: "center",
				gap: "var(--space-2, 8px)",
				flexWrap: "wrap"
			}
		}, snap.readiness === "attention" ? /* @__PURE__ */ React.createElement(UiBadge, { tone: "warning" }, "Attention") : null, /* @__PURE__ */ React.createElement("p", { style: {
			margin: 0,
			fontSize: "14px",
			fontWeight: 600
		} }, statusHeading)), !checking ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: {
			margin: 0,
			fontSize: "13px",
			lineHeight: 1.5,
			color: "var(--text-subtle, inherit)"
		} }, statusDetail), /* @__PURE__ */ React.createElement("p", { style: {
			margin: 0,
			fontSize: "13px",
			lineHeight: 1.5,
			color: "var(--text-subtle, inherit)"
		} }, "Buzz reuses your local ", /* @__PURE__ */ React.createElement("code", null, "agy"), " authentication (", /* @__PURE__ */ React.createElement("code", null, "agy"), ",", " ", /* @__PURE__ */ React.createElement("code", null, "agy acp --login"), ", or ", /* @__PURE__ */ React.createElement("code", null, "GEMINI_API_KEY"), ") and never collects or stores plaintext API keys.")) : null), /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			justifyContent: "flex-end",
			gap: "var(--space-2, 8px)"
		} }, /* @__PURE__ */ React.createElement(UiButton, {
			variant: "ghost",
			loading: checking,
			disabled: checking || saving,
			onClick: () => {
				provider.check();
			}
		}, "Recheck"), ready && dirty ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(UiButton, {
			variant: "subtle",
			disabled: saving,
			onClick: onClose
		}, "Cancel"), /* @__PURE__ */ React.createElement(UiButton, {
			variant: "prominent",
			type: "submit",
			form: "antigravity-provider-defaults-form",
			loading: saving,
			disabled: saving
		}, "Save defaults")) : /* @__PURE__ */ React.createElement(UiButton, {
			variant: "prominent",
			onClick: onClose
		}, "Done")));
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
			for (const entry of settingsDrafts.values()) if (entry.expireTimer !== void 0) clearTimeout(entry.expireTimer);
			settingsDrafts.clear();
			sharedCatalog = EMPTY_MODELS;
		}
	};
}
// src/index.tsx
var inject = [
	"react",
	"agents",
	"host",
	"conversation"
];
function apply(ctx) {
	const React = ctx.react;
	const bridgePool = new AcpBridgePool(ctx.host);
	const transcriptStore = createTranscriptStore(ctx.agents.storage);
	const usageStore = createUsageStore(ctx.agents.storage);
	const providerRuntime = createAntigravityProvider(ctx);
	const queueToggleStore = createQueueToggleStore();
	const runner = createHarnessRunner(ctx, bridgePool, transcriptStore, void 0, providerRuntime.getDefaults, usageStore, (channelId, threadRootId) => queueToggleStore.consume(channelId, threadRootId));
	const queueToggle = registerQueueToggle(ctx, {
		store: queueToggleStore,
		hasWorkingAgentInThread: runner.hasWorkingAgentInThread,
		subscribeWorkState: runner.subscribeWorkState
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
		onRuntimeConfigChanged: (agentKey, next) => runner.notifyRuntimeConfigSaved(agentKey, next)
	});
	const sopsCompletion = registerSopsCompletion(ctx);
	if (typeof ctx.conversation?.registerDetailsPolicy === "function") ctx.conversation.registerDetailsPolicy({
		id: "antigravity-details",
		title: "Antigravity replies",
		opensByDefault: (message) => {
			if (message.audience !== "details") return void 0;
			return ctx.agents.find(message.authorId)?.type === "com.iloveitaly.antigravity/antigravity" ? true : void 0;
		}
	});
	const unregisterProcessLimit = ctx.host.onProcessLimit?.(() => bridgePool.stopIdlest());
	ctx.effect(() => () => {
		unregisterProcessLimit?.();
		queueToggle.dispose();
		sopsCompletion.dispose();
		uiViews.dispose();
		return Promise.all([runner.dispose(), providerRuntime.dispose()]).then(() => void 0);
	}, "antigravity-runtime");
	function AntigravityIcon({ size = 16, "aria-hidden": ariaHidden = true, ...rest }) {
		return /* @__PURE__ */ React.createElement("svg", {
			width: size,
			height: size,
			viewBox: "0 0 207 207",
			fill: "currentColor",
			"aria-hidden": ariaHidden,
			...rest
		}, /* @__PURE__ */ React.createElement("path", { d: "M175.277 181.636C185.19 189.071 200.06 184.115 186.429 170.484C145.536 130.83 154.211 21.7824 103.404 21.7824C52.5979 21.7824 61.2722 130.83 20.3793 170.484C5.50915 185.354 21.6185 189.071 31.5319 181.636C69.9464 155.614 67.4681 109.764 103.404 109.764C139.34 109.764 136.862 155.614 175.277 181.636Z" }));
	}
	const supportsTurnFolderFallback = typeof ctx.agents.harness?.resolveConversationFolder === "function" && typeof ctx.host?.probeDirectory === "function";
	ctx.agents.register({
		id: "antigravity",
		title: "Antigravity",
		description: "Local Google Antigravity (agy acp) coding agent tied to a per-agent workspace directory and custom AGENTS.md.",
		icon: AntigravityIcon,
		supportsGuardedWake: true,
		conversationAddsAttention: true,
		resumes: true,
		credentialsRenewed: providerRuntime.credentialsRenewed,
		invocationRouting: true,
		conversationFolders: true,
		...supportsTurnFolderFallback ? { turnFolderFallback: true } : {},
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
		readModelSettings: (saved, context) => readAntigravityModelSettings(saved, providerRuntime.getDefaults(), context),
		settingsProposal: SETTINGS_PROPOSAL_SUPPORT,
		describeMigration,
		syncedSettings: {
			schema: SYNCED_SETTINGS_SCHEMA,
			withSynced: applySyncedSettings
		},
		provider: {
			...providerRuntime.provider,
			DialogBody: uiViews.ProviderDialogBody,
			DefaultControl: uiViews.ProviderDefaultControl
		},
		Create: uiViews.Create,
		CreateConfiguration: uiViews.CreateConfiguration,
		CreateModel: uiViews.CreateModel,
		createModelReportsReadiness: true,
		CreateThinking: uiViews.CreateThinking,
		models: (agent) => providerRuntime.models(agent),
		usage: (agent, options) => usageStore.readUsage(agent.key, options?.since ?? 0, options?.signal ?? new AbortController().signal),
		tabs: [{
			id: "settings",
			title: "Settings",
			role: "settings",
			splitSettings: true,
			reconcilesConfig: true,
			component: uiViews.SettingsTab
		}, createActivityTab(ctx, transcriptStore, {
			sessions: runner.sessions,
			getConversationLabel: runner.getConversationLabel
		})],
		async readFile(agent, filePath, signal) {
			signal.throwIfAborted();
			if (agent.protection) throw new Error(PROTECTION_UNAVAILABLE);
			if (typeof ctx.host?.readFile !== "function") throw new Error("Workspace file access requires Buzz Desktop with local file host support.");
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
		retire: (agentKey) => runner.retire(agentKey)
	});
}
export { apply, inject };
