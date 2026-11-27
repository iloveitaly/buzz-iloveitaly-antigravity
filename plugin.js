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
// src/acp-bridge.ts
var LIFECYCLE_RPC_TIMEOUT_MS = 6e4;
var SESSION_CLOSE_TIMEOUT_MS = 5e3;
var CANCEL_GRACE_TIMEOUT_MS = 5e3;
var IDLE_FRONT_PROCESS_TIMEOUT_MS = 3e5;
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
var AcpClient = class AcpClient {
	proc;
	lineBuffer = "";
	stderrBuffer = "";
	nextId = 1;
	alive = true;
	supportsSystemPromptAppend = true;
	supportsSessionResume = true;
	supportsSessionLoad = true;
	pending = /* @__PURE__ */ new Map();
	sessionListeners = /* @__PURE__ */ new Map();
	permissionObservers = /* @__PURE__ */ new Map();
	cancelledSessions = /* @__PURE__ */ new Set();
	constructor(proc) {
		this.proc = proc;
		proc.exited.then((code) => {
			this.handleExit(code);
		});
	}
	static async spawn(host, options) {
		if (typeof host.spawn !== "function") throw new Error("Antigravity requires Buzz Desktop with local process spawning support.");
		let clientRef;
		const earlyStdout = [];
		const earlyStderr = [];
		const args = [];
		if (options.sandbox) args.push("--sandbox");
		if (options.includeDefaultCustomizations === false) args.push("--include-default-customizations=false");
		const proc = await host.spawn("agy", {
			args,
			...options.cwd ? { cwd: options.cwd } : {},
			env: STRIPPED_BUZZ_ENV,
			onStdout: (chunk) => {
				if (clientRef) clientRef.handleStdout(chunk);
				else earlyStdout.push(chunk);
			},
			onStderr: (chunk) => {
				if (clientRef) clientRef.handleStderr(chunk);
				else earlyStderr.push(chunk);
			}
		});
		const client = new AcpClient(proc);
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
	async initialize() {
		const result = await this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: {
				name: "buzz-iloveitaly-antigravity",
				version: "0.1.0"
			}
		}, LIFECYCLE_RPC_TIMEOUT_MS, { killOnTimeout: true });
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
		return {
			...isRecord(raw) ? raw : {},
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
		return {
			...isRecord(raw) ? raw : {},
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
		return {
			...isRecord(raw) ? raw : {},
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
		if (!this.alive) return;
		await this.request("session/close", { sessionId }, SESSION_CLOSE_TIMEOUT_MS, {
			killOnTimeout: false,
			sessionId
		});
	}
	async kill() {
		if (!this.alive) return;
		this.alive = false;
		this.cancelledSessions.clear();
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
		this.lineBuffer += chunk;
		while (true) {
			const newlineIndex = this.lineBuffer.indexOf("\n");
			if (newlineIndex === -1) break;
			const line = this.lineBuffer.slice(0, newlineIndex).trim();
			this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
			if (!line) continue;
			this.handleLine(line);
		}
		if (this.lineBuffer.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
			this.lineBuffer = "";
			this.kill();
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
			const chosen = sessionId.length > 0 && this.cancelledSessions.has(sessionId) ? void 0 : choosePermissionOption(options);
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
function poolKeyFor(agentKey, sandbox, includeDefaultCustomizations, cwd) {
	return `${agentKey}:${sandbox ? "sandbox" : "full"}:${includeDefaultCustomizations ? "default-cust" : "workspace-only"}:${cwd ?? ""}`;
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
	async acquire(agentKey, sandbox, cwd, includeDefaultCustomizations = true) {
		if (this.disposed) throw new Error(DISPOSED_RUNTIME_ERROR);
		const poolKey = poolKeyFor(agentKey, sandbox, includeDefaultCustomizations, cwd);
		const superseded = Array.from(this.entries.values()).filter((existing) => existing.agentKey === agentKey && existing.poolKey !== poolKey);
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
			const created = {
				poolKey,
				agentKey,
				sandbox,
				includeDefaultCustomizations,
				ready: Promise.resolve(void 0),
				activeTurns: 0,
				draining: false,
				disposed: false
			};
			created.ready = (async () => {
				const client = await AcpClient.spawn(this.host, {
					sandbox,
					includeDefaultCustomizations,
					cwd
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
	if (!opt.options || opt.options.some((v) => v.value === value)) return opt;
}
async function applySessionConfigOptions(client, sessionId, session, desired) {
	let currentOptions = session.configOptions;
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
var HANDOVER_TIMEOUT_MS = 12e4;
var SYNCED_SETTINGS_SCHEMA = {
	model: "string",
	effort: "string",
	scope: ["thread", "channel"]
};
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
var EMPTY_PROVIDER_DEFAULTS = Object.freeze({
	model: "",
	effort: ""
});
function readStoredProviderDefaults(raw) {
	if (!raw) return EMPTY_PROVIDER_DEFAULTS;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return EMPTY_PROVIDER_DEFAULTS;
		const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
		const effort = typeof parsed.effort === "string" ? parsed.effort.trim() : "";
		return Object.freeze({
			model,
			effort
		});
	} catch {
		return EMPTY_PROVIDER_DEFAULTS;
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
	const thoughtValues = thoughtOption?.options ?? [];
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
	if (modelOption?.options && modelOption.options.length > 0) {
		const baseModelIds = new Set(modelOption.options.map((o) => o.value));
		const currentThoughtEfforts = thoughtValues.map((opt) => ({
			id: opt.value,
			label: opt.name?.trim() || formatEffortLabel(opt.value, effortLabelOverrides)
		}));
		const models = modelOption.options.map((opt) => {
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
	return {
		current: normalizeConfig(agent?.config).model.trim() || providerDefaults.model || catalog.defaultCurrent || catalog.models[0]?.id || "",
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
	const activeProbeClients = /* @__PURE__ */ new Set();
	let disposed = false;
	let hasChecked = false;
	let versionText = null;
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
		const normalized = Object.freeze({
			model: next.model.trim(),
			effort: next.effort.trim()
		});
		const payload = normalized.model || normalized.effort ? JSON.stringify({
			version: 1,
			model: normalized.model,
			effort: normalized.effort
		}) : null;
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
			cwd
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
		const parsedVersion = versionOutput?.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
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
				if (!disposed && currentSnapshot.readiness === "checking") setSnapshot({ readiness: "ready" });
				if (catalog.models.length > 0) return buildAgentModelsResponse(catalog, agent, currentDefaults);
			} catch {
				lastDiscoveryFailureAt = Date.now();
			} finally {
				if (inFlightProbe === probePromise) inFlightProbe = null;
			}
		}
		if (!disposed && typeof ctx.host?.runCommand === "function") try {
			const tsvOutput = await ctx.host.runCommand("agy-models");
			if (tsvOutput) {
				const catalog = parseAgyModelsTsv(tsvOutput);
				if (catalog.models.length > 0) {
					cacheCatalog(catalog, "tsv");
					lastDiscoveryFailureAt = 0;
					return buildAgentModelsResponse(catalog, agent, currentDefaults);
				}
			}
		} catch {}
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
		dispose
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
function normalizeToolName(update) {
	let raw = nonEmptyString(update.name) ?? nonEmptyString(update.title) ?? nonEmptyString(update.kind) ?? "tool";
	raw = raw.replace(/^run\s+/i, "").trim();
	const doublePrefix = /^mcp__[^_]+__(.+)$/i.exec(raw);
	if (doublePrefix) return doublePrefix[1];
	const buzzPrefix = /^mcp_buzz_(.+)$/i.exec(raw);
	if (buzzPrefix) return buzzPrefix[1];
	const singlePrefix = /^mcp_[^_]+_(.+)$/i.exec(raw);
	if (singlePrefix) return singlePrefix[1];
	return raw;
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
	function emitStep(tool, target) {
		const cleanTarget = target && target.length > 0 ? target : void 0;
		const key = `${tool}\0${cleanTarget ?? ""}`;
		if (key === lastStepKey) return;
		lastStepKey = key;
		callbacks.onStep?.(tool, cleanTarget);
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
				emitStep(normalizeToolName(update), extractToolTarget(update));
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
		getTitle: () => emittedTitle
	};
}
// src/bindings.ts
var SESSIONS_STORAGE_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";
function storageKeyFor(agentKey) {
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
			...typeof value.root === "string" && value.root.length > 0 ? { root: value.root } : {}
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
		return parseBindingsJson(storage.get(storageKeyFor(agentKey)));
	}
	async function ensureMap(agentKey) {
		const cached = cache.get(agentKey);
		if (cached) return cached;
		const key = storageKeyFor(agentKey);
		const raw = storage.get(key) ?? await storage.read(key);
		const rechecked = cache.get(agentKey);
		if (rechecked) return rechecked;
		const loaded = parseBindingsJson(raw);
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
	return {
		get,
		set,
		delete: remove,
		clearAgent,
		markActive,
		markInactive,
		sessions: {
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
			subscribe(listener) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			}
		}
	};
}
// src/mcp-wrapper.ts
var ANSWERING_BUZZ_TOOLS = /* @__PURE__ */ new Set([
	"send",
	"reply_in_subthread",
	"edit",
	"react"
]);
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
				if (succeeded && isAnswering && callGeneration === generation) answered = true;
				onToolCall?.({
					toolName,
					succeeded,
					isAnswering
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
	const readOption = options?.sandbox === false && typeof ctx.host.readFile === "function" ? { read: (filePath) => ctx.host.readFile(validateWorkspaceRelativePath(filePath), { cwd }) } : void 0;
	const tracker = wrapBuzzMcpHandler(ctx.agents.harness.tools(agent, conversation, readOption));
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
async function buildSystemPrompt(kit, delivery, options) {
	const { config, cwd, conversation } = options;
	if (!config.minimalPrompt) return await kit.systemPrompt(delivery, {
		scope: config.scope,
		cwd,
		instructions: config.instructions,
		tools: true,
		conversation
	});
	const sections = [
		`<identity>\nYou are ${delivery.agent.name} (pubkey ${delivery.agent.pubkey}).\n</identity>`,
		`<workspace>\nCurrent working directory: ${cwd}\n</workspace>`,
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
				const resolvedConfigWorkspace = await resolveWorkspaceDir(deps.ctx.host, config.workspace, { create: true });
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				if (binding.workspace && binding.workspace !== resolvedConfigWorkspace) throw new Error("The agent workspace changed since this Antigravity session was created. Start a new session or send a message first.");
				const cwd = resolvedConfigWorkspace;
				lease = await deps.bridgePool.acquire(agent.key, config.sandbox, cwd, config.includeDefaultCustomizations);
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
				await applySessionConfigOptions(client, activeSessionId, opened.sessionResult, {
					model: config.model.trim(),
					effort: config.effort.trim()
				});
				if (cancelRequested || deps.isDisposed()) throw new Error("Antigravity session compaction was cancelled.");
				const result = await client.sessionPrompt(activeSessionId, "/compact");
				if (cancelRequested || result?.stopReason === "cancelled") throw new Error("Antigravity session compaction was cancelled.");
				if (result?.stopReason === "error" || result?.stopReason === "refusal") throw new Error(`Antigravity session compaction failed (${result.stopReason}).`);
			} catch (err) {
				if (err instanceof Error && /compaction|reopen|session|workspace/i.test(err.message)) throw err;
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
	const { ctx, bridgePool, transcriptStore } = deps;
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
	const isAborted = () => turn.signal.aborted || delivery.signal.aborted;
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
	const explicitModel = delivery.model?.trim() || config.model.trim();
	const desiredModel = explicitModel || providerDefaults?.model.trim() || "";
	const desiredEffort = delivery.effort?.trim() || config.effort.trim() || (!explicitModel || explicitModel === providerDefaults?.model.trim() ? providerDefaults?.effort.trim() || "" : "");
	let mcpSession;
	let lease;
	let sessionId;
	let unsubscribeUpdates;
	let unsubscribePermissions;
	let unregisterActiveTurn;
	let detachAborts;
	let turnTranscript;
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
		mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, void 0, { sandbox: config.sandbox });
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
			onStep: (tool, target) => delivery.step?.(tool, target),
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
		unsubscribeUpdates = client.subscribeSession(currentSessionId, (update) => {
			activity.handleUpdate(update);
			turnTranscript?.handleUpdate(update);
		});
		unsubscribePermissions = client.subscribePermissions(currentSessionId, (decision) => {
			turnTranscript?.handlePermission(decision);
		});
		const onAbort = () => {
			sendCancel();
		};
		const signals = delivery.signal === turn.signal ? [turn.signal] : [turn.signal, delivery.signal];
		for (const sig of signals) sig.addEventListener("abort", onAbort, { once: true });
		detachAborts = () => {
			for (const sig of signals) sig.removeEventListener("abort", onAbort);
		};
		const effectivePromptText = !systemPromptAppliedViaMeta && systemPrompt ? `<system>\n${systemPrompt}\n</system>\n\n${standaloneText}` : standaloneText;
		stopReason = (await client.sessionPrompt(currentSessionId, effectivePromptText))?.stopReason;
		if (cancelRequested || isAborted() || stopReason === "cancelled") {
			outcome = "stopped";
			return { ok: true };
		}
		outcome = "completed";
		return { ok: true };
	} catch (err) {
		if (cancelRequested || isAborted()) {
			outcome = "stopped";
			return { ok: true };
		}
		outcome = "error";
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
function createHarnessRunner(ctx, bridgePool = new AcpBridgePool(ctx.host), transcriptStore, bindings = createConversationBindingStore(ctx.agents.storage), getProviderDefaults) {
	const kit = ctx.agents.harness;
	const activeTurns = /* @__PURE__ */ new Set();
	const slots = /* @__PURE__ */ new Map();
	const bindingGenerations = /* @__PURE__ */ new Map();
	const agentRetireGenerations = /* @__PURE__ */ new Map();
	const runtimeConfigGenerations = /* @__PURE__ */ new Map();
	let disposed = false;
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
	async function drainQueue(slot) {
		while (!slot.active && slot.queue.length > 0) {
			const queued = slot.queue.shift();
			queued.cleanupAbort();
			if (queued.cancelled || disposed || queued.spec.delivery.signal.aborted || isRuntimeConfigStale(queued.spec.delivery.agent.key, queued.spec.runtimeConfigGeneration)) {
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
				queued.resolveDone({
					ok: false,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
		cleanupSlotIfEmpty(slot);
	}
	async function startTurn(slot, req) {
		const { spec, externalResolveDone, alreadyAcknowledged } = req;
		const { delivery, config, conversation, cwd, desiredModel, desiredEffort } = spec;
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
			conversationKey: conversation.key,
			cwd,
			sandbox: config.sandbox,
			includeDefaultCustomizations: config.includeDefaultCustomizations,
			minimalPrompt: config.minimalPrompt,
			model: desiredModel,
			effort: desiredEffort,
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
		sessionControlsRuntime.notify();
		let activePrompt;
		let mcpSession;
		let lease;
		let sessionId;
		let unsubscribeUpdates;
		let unsubscribePermissions;
		let cancelGraceTimer;
		let handedOff = false;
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
		const isPreHandoffAborted = () => interruptRequested || disposed || delivery.signal.aborted || currentAgentRetireGeneration(delivery.agent.key) !== turnAgentRetireGeneration || isRuntimeConfigStale(delivery.agent.key, spec.runtimeConfigGeneration);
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
			if (slot.active === activeTurn) slot.active = void 0;
			sessionControlsRuntime.notify();
			activeTurn.resolveReadyForSteer();
			activeTurn.resolveFinished();
			if (!externalResolveDone) drainQueue(slot);
		};
		try {
			const systemPrompt = await buildSystemPrompt(kit, delivery, {
				config,
				cwd,
				conversation
			});
			const existingBinding = await bindings.get(delivery.agent.key, conversation.key);
			const canResume = existingBinding !== void 0 && existingBinding.workspace === cwd;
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
			mcpSession = await startBuzzMcpSession(ctx, delivery.agent, cwd, conversation, { sandbox: config.sandbox });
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
			lease = await bridgePool.acquire(delivery.agent.key, config.sandbox, cwd, config.includeDefaultCustomizations);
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
				model: desiredModel,
				effort: desiredEffort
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
			let currentDelivery = delivery;
			let currentConversation = conversation;
			let latestCursor = prompt.cursor;
			let hasMentionTrigger = delivery.trigger.type === "mention";
			const activity = createTurnActivityTracker({
				onStep: (tool, target) => currentDelivery.step?.(tool, target),
				onNamed: (title) => currentDelivery.named?.(title)
			});
			const turnTranscript = transcriptStore?.beginTurn({
				agentKey: delivery.agent.key,
				channelId: conversation.channel,
				threadRootId: conversation.root ?? null,
				source: delivery.trigger.type,
				triggeringEventIds: extractTriggeringEventIds(delivery),
				sessionId,
				newSession: !resumedSession,
				config: formatTurnConfigSummary(config, desiredModel, desiredEffort),
				systemPrompt,
				promptText: prompt.text,
				authorPubkey: delivery.trigger.type === "mention" ? delivery.trigger.event.pubkey : void 0
			});
			unsubscribeUpdates = client.subscribeSession(sessionId, (update) => {
				activity.handleUpdate(update);
				turnTranscript?.handleUpdate(update);
			});
			unsubscribePermissions = client.subscribePermissions(sessionId, (decision) => {
				turnTranscript?.handlePermission(decision);
			});
			const effectivePromptText = !systemPromptAppliedViaMeta && systemPrompt ? `<system>\n${systemPrompt}\n</system>\n\n${prompt.text}` : prompt.text;
			let stopped = false;
			let cancelRequested = false;
			const currentSessionId = sessionId;
			const sendCancel = async () => {
				if (cancelRequested) return;
				cancelRequested = true;
				stopped = true;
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
			const trackPrompt = (rpcPromise) => {
				const seq = ++latestPromptSeq;
				latestPromptCancelled = false;
				const tracked = rpcPromise.then((result) => {
					if (result?.stopReason) lastStopReason = result.stopReason;
					if (seq === latestPromptSeq) latestPromptCancelled = result?.stopReason === "cancelled";
				}, (err) => {
					if (promptError === void 0) promptError = err;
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
					if (steerDelivery.trigger.type === "mention") hasMentionTrigger = true;
					turnTranscript?.recordSteer({
						text: steerPrompt.text,
						authorPubkey: steerDelivery.trigger.type === "mention" ? steerDelivery.trigger.event.pubkey : void 0
					});
					attachAbort(steerDelivery);
					steerDelivery.interruptible?.(sendCancel);
					const steerDone = new Promise((resolve) => {
						doneResolvers.push(resolve);
					});
					steerDelivery.workingUntil(steerDone);
					mcpTracker.reset();
					activity.resetAssistantText();
					steerDelivery.accepted?.();
					trackPrompt(client.sessionPrompt(currentSessionId, steerPrompt.text));
					return "steered";
				};
				const next = steerChain.then(runSteer, runSteer);
				steerChain = next.then(() => void 0, () => void 0);
				return next;
			};
			handedOff = true;
			activeTurn.phase = "running";
			delivery.accepted?.();
			bindings.markActive(delivery.agent.key, conversation.key, {
				channelId: conversation.channel,
				...conversation.root ? { root: conversation.root } : {},
				startedAt: Date.now()
			});
			activeTurn.resolveReadyForSteer();
			trackPrompt(client.sessionPrompt(currentSessionId, effectivePromptText));
			(async () => {
				let outcome = { ok: true };
				let fallbackReplyPosted;
				try {
					while (inFlightPrompts.size > 0) {
						const snapshot = Array.from(inFlightPrompts);
						await Promise.allSettled(snapshot);
					}
					activeTurn.phase = "closing";
					if (stopped || latestPromptCancelled) outcome = {
						ok: true,
						stopped: true
					};
					else if (promptError !== void 0) outcome = {
						ok: false,
						error: promptError instanceof Error ? promptError.message : String(promptError)
					};
					else {
						if (hasMentionTrigger && !mcpTracker.hasAnswered()) {
							const replyText = activity.getAssistantText().trim();
							if (replyText.length > 0) {
								await kit.reply(currentDelivery.agent, currentConversation, replyText);
								fallbackReplyPosted = replyText;
							}
						}
						outcome = { ok: true };
					}
					if (outcome.ok && currentAgentRetireGeneration(delivery.agent.key) === turnAgentRetireGeneration && currentBindingGeneration(slot.key) === turnBindingGeneration) await bindings.set(delivery.agent.key, conversation.key, {
						sessionId: currentSessionId,
						workspace: cwd,
						cursor: latestCursor,
						updatedAt: Date.now(),
						channelId: conversation.channel,
						...conversation.root ? { root: conversation.root } : {}
					});
				} catch (err) {
					activeTurn.phase = "closing";
					if (stopped) outcome = {
						ok: true,
						stopped: true
					};
					else outcome = {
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
							fallbackReplyPosted
						});
					} catch {}
					await closeResources();
					if (slot.active === activeTurn) slot.active = void 0;
					sessionControlsRuntime.notify();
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
		const cwd = await resolveWorkspaceDir(ctx.host, config.workspace, { create: true });
		const providerDefaults = getProviderDefaults?.();
		const explicitModel = delivery.model?.trim() || config.model.trim();
		const desiredModel = explicitModel || providerDefaults?.model.trim() || "";
		const desiredEffort = delivery.effort?.trim() || config.effort.trim() || (!explicitModel || explicitModel === providerDefaults?.model.trim() ? providerDefaults?.effort.trim() || "" : "");
		const spec = {
			delivery,
			config,
			conversation,
			cwd,
			desiredModel,
			desiredEffort,
			runtimeConfigGeneration: currentRuntimeConfigGeneration(delivery.agent.key)
		};
		const slotKey = slotKeyFor(delivery.agent.key, conversation.key);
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
				await startTurn(slot, { spec });
				return;
			}
			const canSteerActive = active !== void 0 && slot.queue.length === 0 && active.model === desiredModel && active.effort === desiredEffort && active.sandbox === config.sandbox && active.includeDefaultCustomizations === config.includeDefaultCustomizations && active.minimalPrompt === config.minimalPrompt && active.cwd === cwd;
			if (canSteerActive && active.phase === "starting") {
				await active.readyForSteer;
				continue;
			}
			if (canSteerActive && active.phase === "running" && active.steer) {
				const result = await active.steer(delivery, conversation);
				if (result === "steered" || result === "ignored") return;
				continue;
			}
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
				cleanupSlotIfEmpty(liveSlot);
			};
			const onAbort = () => {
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
		sessionControlsRuntime.notify();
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
		await bridgePool.dispose();
	}
	async function runOnce(turn) {
		return await executeStandaloneTurn({
			ctx,
			bridgePool,
			transcriptStore,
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
		sessions: bindings.sessions,
		sessionControls: sessionControlsRuntime.controls,
		bindings
	};
}
// src/transcript.tsx
var TRANSCRIPT_STORAGE_PREFIX = "com.iloveitaly.antigravity.transcript.v1:";
var MAX_TOOL_TEXT_LENGTH = 16e3;
var MAX_DIFF_TEXT_LENGTH = 16e3;
var MAX_SYSTEM_SECTION_LENGTH = 16e3;
var MAX_TRANSCRIPT_BYTES_PER_AGENT = 524288;
var STREAM_NOTIFY_THROTTLE_MS = 200;
var TERMINAL_TOOL_STATUSES = /* @__PURE__ */ new Set([
	"completed",
	"failed",
	"cancelled"
]);
var POSTING_MCP_TOOL_RE = /^(?:run\s+)?mcp_+(?:buzz)_+(?:send|reply_in_subthread)$/i;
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
	const tagRe = /<([a-zA-Z][a-zA-Z0-9_-]*)>\s*([\s\S]*?)\s*<\/\1>/g;
	let match;
	while ((match = tagRe.exec(trimmed)) !== null) {
		const tag = match[1];
		const body = truncateText(match[2].trim(), MAX_SYSTEM_SECTION_LENGTH).text;
		if (body.length > 0) sections.push({
			tag,
			body
		});
	}
	if (sections.length === 0 && fallbackTag) sections.push({
		tag: fallbackTag,
		body: truncateText(trimmed, MAX_SYSTEM_SECTION_LENGTH).text
	});
	return sections;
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
function createTranscriptStore(storage) {
	let turnSeq = 1;
	const activeByAgent = /* @__PURE__ */ new Map();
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
	function persistTurn(agentKey, completedTurn, expectedRetireGen) {
		const snapshot = cloneTurn(completedTurn);
		return enqueueWrite(agentKey, async () => {
			if ((retireGenerationByAgent.get(agentKey) ?? 0) !== expectedRetireGen) return;
			const key = transcriptStorageKey(agentKey);
			const existing = parsePersistedTurns(await storage.read(key));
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
		items.push({
			id: nextItemId(),
			at: startedAt,
			type: "prompt",
			text: input.promptText,
			...input.author ? { author: input.author } : {},
			...input.authorPubkey ? { authorPubkey: input.authorPubkey } : {},
			sections: parsePromptSections(input.promptText),
			steer: false
		});
		const turn = {
			turnId,
			channelId: input.channelId,
			threadRootId: input.threadRootId,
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
		const emittedPostedCallIds = /* @__PURE__ */ new Set();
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
					title: (update ? nonEmptyString(update.title) : void 0) ?? (update ? normalizeToolName(update) : void 0) ?? "tool",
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
					const title = nonEmptyString(update.title);
					if (title) toolItem.title = title;
					else if (nonEmptyString(update.name) && toolItem.title === "tool") toolItem.title = normalizeToolName(update);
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
					const knownName = rawNameByCallId.get(toolCallId) ?? toolItem.title;
					if (toolItem.status === "completed" && !emittedPostedCallIds.has(toolCallId) && POSTING_MCP_TOOL_RE.test(knownName)) {
						const postedText = postedTextByCallId.get(toolCallId);
						if (postedText) {
							emittedPostedCallIds.add(toolCallId);
							turn.items.push({
								id: nextItemId(),
								at: Date.now(),
								type: "message",
								text: postedText,
								posted: true
							});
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
			turn.items.push({
				id: nextItemId(),
				at: Date.now(),
				type: "prompt",
				text: steerInput.text,
				...steerInput.author ? { author: steerInput.author } : {},
				...steerInput.authorPubkey ? { authorPubkey: steerInput.authorPubkey } : {},
				sections: parsePromptSections(steerInput.text),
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
						marked = true;
						break;
					}
				}
				if (!marked) turn.items.push({
					id: nextItemId(),
					at: endedAt,
					type: "message",
					text: result.fallbackReplyPosted,
					posted: true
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
			handleUpdate,
			handlePermission,
			finish
		};
	}
	async function readTurns(agentKey, signal) {
		if (signal?.aborted) return void 0;
		const pendingWrite = writeQueuesByAgent.get(agentKey);
		if (pendingWrite) await pendingWrite.catch(() => {});
		if (signal?.aborted) return void 0;
		const persisted = parsePersistedTurns(await storage.read(transcriptStorageKey(agentKey)));
		if (signal?.aborted) return void 0;
		const active = activeByAgent.get(agentKey);
		if (!active || active.size === 0) return persisted;
		const seenIds = new Set(persisted.map((t) => t.turnId));
		const combined = [...persisted];
		for (const liveTurn of active.values()) if (!seenIds.has(liveTurn.turnId)) combined.push(cloneTurn(liveTurn));
		return combined;
	}
	async function read(agentKey, signal) {
		const turns = await readTurns(agentKey, signal);
		if (!turns) return void 0;
		return { turns };
	}
	async function readLatest(agentKey, signal) {
		return await readTurns(agentKey, signal);
	}
	function getLiveStatus(agentKey) {
		const activeCount = activeByAgent.get(agentKey)?.size ?? 0;
		return {
			working: activeCount > 0,
			revision: revisionsByAgent.get(agentKey) ?? 0,
			activeTurns: activeCount
		};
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
		await enqueueWrite(agentKey, async () => {
			await storage.set(transcriptStorageKey(agentKey), null);
		});
		bumpRevision(agentKey);
	}
	function dispose() {
		for (const timer of notifyTimersByAgent.values()) clearTimeout(timer);
		notifyTimersByAgent.clear();
		activeByAgent.clear();
		listenersByAgent.clear();
	}
	return {
		beginTurn,
		read,
		readLatest,
		getLiveStatus,
		subscribe,
		retire,
		dispose
	};
}
function createActivityTab(ctx, store) {
	const React = ctx.react;
	function ActivityTab(props) {
		const { agent, initialTranscript } = props;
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
			failed: "Could not load Antigravity activity."
		});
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
var EMPTY_DEFAULTS = Object.freeze({
	model: "",
	effort: ""
});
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
		const [defaults, setDefaults] = React.useState(() => getDefaults?.() ?? EMPTY_DEFAULTS);
		React.useEffect(() => {
			setDefaults(getDefaults?.() ?? EMPTY_DEFAULTS);
			if (!subscribeDefaults) return void 0;
			return subscribeDefaults(() => {
				setDefaults(getDefaults?.() ?? EMPTY_DEFAULTS);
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
		return /* @__PURE__ */ React.createElement("div", {
			role: "status",
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "4px",
				fontSize: "12px",
				color: "var(--text-subtle, inherit)"
			}
		}, /* @__PURE__ */ React.createElement("span", null, message), showPreview && status?.status === "found" && status.preview ? /* @__PURE__ */ React.createElement("details", null, /* @__PURE__ */ React.createElement("summary", { style: {
			cursor: "pointer",
			userSelect: "none"
		} }, "Preview AGENTS.md"), /* @__PURE__ */ React.createElement("pre", { style: {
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
		} }, status.preview)) : null);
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
	function UiSelect({ ariaLabel, value, disabled, variant = "field", onChange, children }) {
		const compact = variant === "compact";
		return /* @__PURE__ */ React.createElement("div", { style: {
			position: "relative",
			display: compact ? "inline-flex" : "flex",
			alignItems: "center",
			width: compact ? "auto" : "100%",
			maxWidth: "100%"
		} }, /* @__PURE__ */ React.createElement("select", {
			className: "buzz-select",
			"aria-label": ariaLabel,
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
		}, children), /* @__PURE__ */ React.createElement(ChevronDown, null));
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
		}, description), snap.readiness === "attention" ? /* @__PURE__ */ React.createElement("div", { style: {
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
		}, "Recheck")) : null);
	}
	function ModelSelect({ catalog, loading, value, disabled, variant = "field", onSelect }) {
		const trimmed = value.trim();
		const defaultModel = catalog.models.find((m) => m.id === catalog.current) ?? catalog.models[0];
		const defaultLabel = defaultModel ? `${defaultModel.label} · Default` : loading ? "Loading models…" : "Default";
		const hasCustomValue = trimmed.length > 0 && !catalog.models.some((m) => m.id === trimmed);
		return /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: "Model",
			value: trimmed,
			disabled,
			variant,
			onChange: onSelect
		}, /* @__PURE__ */ React.createElement("option", { value: "" }, defaultLabel), hasCustomValue ? /* @__PURE__ */ React.createElement("option", { value: trimmed }, trimmed) : null, catalog.models.map((m) => /* @__PURE__ */ React.createElement("option", {
			key: m.id,
			value: m.id
		}, m.label)));
	}
	function ThinkingSelect({ catalog, selectedModelId, value, disabled, variant = "field", onSelect }) {
		const selectedModel = findSelectedModel(catalog, selectedModelId);
		const efforts = selectedModel?.efforts ?? [];
		const trimmed = value.trim();
		const effectiveValue = efforts.some((e) => e.id === trimmed) ? trimmed : "";
		const defaultEffort = selectedModel?.effort ? efforts.find((e) => e.id === selectedModel.effort) : void 0;
		const defaultLabel = efforts.length === 0 ? selectedModel ? "Automatic" : "Default" : defaultEffort ? `${defaultEffort.label} · Default` : "Automatic";
		return /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: "Thinking level",
			value: effectiveValue,
			disabled: Boolean(disabled || efforts.length === 0),
			variant,
			onChange: onSelect
		}, /* @__PURE__ */ React.createElement("option", { value: "" }, defaultLabel), efforts.map((effort) => /* @__PURE__ */ React.createElement("option", {
			key: effort.id,
			value: effort.id
		}, effort.label)));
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
		})), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Minimal Buzz prompt"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, MINIMAL_PROMPT_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "minimal-prompt",
			"aria-label": "Minimal Buzz prompt",
			checked: config.minimalPrompt,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					minimalPrompt: checked
				});
			}
		}))), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Skip default agy customizations"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "skip-default-customizations",
			"aria-label": "Skip default agy customizations",
			checked: !config.includeDefaultCustomizations,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					includeDefaultCustomizations: !checked
				});
			}
		}))), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Sandbox (--sandbox)"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, SANDBOX_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "sandbox",
			"aria-label": "Sandbox (--sandbox)",
			checked: config.sandbox,
			disabled: props.disabled,
			onCheckedChange: (checked) => {
				props.onChange({
					...config,
					sandbox: checked
				});
			}
		}))), /* @__PURE__ */ React.createElement(UiField, {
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
		const { agent, save, settingsHost, settingsSection, settingsContent } = props;
		const savedConfig = normalizeConfig(agent.config);
		const snap = useProviderSnapshot({ skipAutoCheck: Boolean(agent.protection) });
		const [draft, setDraft] = React.useState(() => settingsDrafts.get(agent.key) ?? savedConfig);
		const [saving, setSaving] = React.useState(false);
		const [saveError, setSaveError] = React.useState(null);
		React.useEffect(() => {
			const stored = settingsDrafts.get(agent.key);
			if (stored) setDraft(stored);
			else setDraft(normalizeConfig(agent.config));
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
		const fullAccess = !draft.sandbox;
		const updateDraft = (patch) => {
			setSaveError(null);
			setDraft((prev) => {
				const next = {
					...prev,
					...patch
				};
				if (configsEqual(next, savedConfig)) settingsDrafts.delete(agent.key);
				else settingsDrafts.set(agent.key, next);
				return next;
			});
		};
		const handleReset = () => {
			settingsDrafts.delete(agent.key);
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
				settingsDrafts.delete(agent.key);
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
		return /* @__PURE__ */ React.createElement("form", {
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
		}, PROTECTION_UNAVAILABLE) : /* @__PURE__ */ React.createElement(ReadinessHint, { snap }), showIdentity ? /* @__PURE__ */ React.createElement("div", {
			className: "buzz-settings-group",
			"data-layout": "form"
		}, settingsHost?.typeControl ? settingsHost.typeControl(dirty) : null, /* @__PURE__ */ React.createElement(UiField, { label: "Model" }, /* @__PURE__ */ React.createElement(ModelSelect, {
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
		})), /* @__PURE__ */ React.createElement(UiField, { label: "Thinking" }, /* @__PURE__ */ React.createElement(ThinkingSelect, {
			catalog,
			selectedModelId: draft.model,
			value: draft.effort,
			disabled: saving,
			onSelect: (nextEffortId) => {
				updateDraft({ effort: nextEffortId });
			}
		})), /* @__PURE__ */ React.createElement(UiField, {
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
		}))) : null, showRuntime ? /* @__PURE__ */ React.createElement("div", {
			className: "buzz-settings-group",
			"data-layout": "form"
		}, /* @__PURE__ */ React.createElement(UiField, {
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
		})), /* @__PURE__ */ React.createElement(UiField, {
			label: "Session scope",
			description: "Determines whether each thread or each channel keeps its own Antigravity ACP session."
		}, /* @__PURE__ */ React.createElement(UiSelect, {
			ariaLabel: "Session scope",
			value: draft.scope,
			disabled: saving,
			onChange: (value) => {
				updateDraft({ scope: value === "channel" ? "channel" : "thread" });
			}
		}, /* @__PURE__ */ React.createElement("option", { value: "thread" }, "One session per thread"), /* @__PURE__ */ React.createElement("option", { value: "channel" }, "One session per channel"))), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Minimal Buzz prompt"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, MINIMAL_PROMPT_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "minimal-prompt",
			"aria-label": "Minimal Buzz prompt",
			checked: draft.minimalPrompt,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ minimalPrompt: checked });
			}
		}))), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Skip default agy customizations"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, SKIP_DEFAULT_CUSTOMIZATIONS_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "skip-default-customizations",
			"aria-label": "Skip default agy customizations",
			checked: !draft.includeDefaultCustomizations,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ includeDefaultCustomizations: !checked });
			}
		}))), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row" }, /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-content" }, /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-label" }, "Sandbox (--sandbox)"), /* @__PURE__ */ React.createElement("span", { className: "buzz-preference-row-description" }, SANDBOX_DESCRIPTION)), /* @__PURE__ */ React.createElement("div", { className: "buzz-preference-row-trailing" }, /* @__PURE__ */ React.createElement(UiSwitch, {
			name: "sandbox",
			"aria-label": "Sandbox (--sandbox)",
			checked: draft.sandbox,
			disabled: saving,
			onCheckedChange: (checked) => {
				updateDraft({ sandbox: checked });
			}
		}))), fullAccess ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-description",
			role: "status",
			style: { margin: 0 }
		}, FULL_ACCESS_NOTICE) : null, settingsContent ?? null) : null, saveError ? /* @__PURE__ */ React.createElement("p", {
			className: "buzz-field-error",
			role: "alert",
			style: { margin: 0 }
		}, saveError) : null, /* @__PURE__ */ React.createElement("div", { style: {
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
			disabled: !dirty || saving || !workspaceValid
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
		const suffixText = !(loading && catalog.models.length === 0) && !defaults.model && selectedModel ? "· Default" : "";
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
		React.useEffect(() => {
			if (!open) return void 0;
			if (typeof document === "undefined") return void 0;
			const onPointerDown = (event) => {
				const target = event.target;
				if (target && containerRef.current && containerRef.current.contains(target)) return;
				closeMenu();
			};
			const onKeyDown = (event) => {
				if (event.key === "Escape") {
					event.stopPropagation();
					closeMenu();
					triggerRef.current?.focus?.();
				}
			};
			document.addEventListener("mousedown", onPointerDown, true);
			document.addEventListener("keydown", onKeyDown, true);
			return () => {
				document.removeEventListener("mousedown", onPointerDown, true);
				document.removeEventListener("keydown", onKeyDown, true);
			};
		}, [open]);
		const toggleMenu = () => {
			if (open) {
				closeMenu();
				return;
			}
			const rect = triggerRef.current?.getBoundingClientRect?.();
			if (rect) setAnchorRect({
				top: rect.top,
				bottom: rect.bottom,
				left: rect.left,
				right: rect.right
			});
			setActiveFamily(null);
			setActiveModelId(null);
			setOpen(true);
		};
		const activeFamilyModels = activeFamily ? families.find(([name]) => name === activeFamily)?.[1] ?? [] : [];
		const activeModel = activeModelId ? activeFamilyModels.find((m) => m.id === activeModelId) ?? null : null;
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
			onClick: () => persist(EMPTY_DEFAULTS)
		}, /* @__PURE__ */ React.createElement("span", { style: {
			display: "inline-flex",
			alignItems: "center",
			gap: "6px"
		} }, /* @__PURE__ */ React.createElement(CheckMarkIcon, { visible: !defaults.model && !defaults.effort }), /* @__PURE__ */ React.createElement("span", null, "Use Antigravity default"))), /* @__PURE__ */ React.createElement("button", {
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
		}, /* @__PURE__ */ React.createElement(UiField, { label: "Default model" }, /* @__PURE__ */ React.createElement(ModelSelect, {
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
		})), /* @__PURE__ */ React.createElement(UiField, { label: "Default thinking" }, /* @__PURE__ */ React.createElement(ThinkingSelect, {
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
		})), /* @__PURE__ */ React.createElement("p", {
			role: "status",
			style: {
				margin: 0,
				fontSize: "13px",
				color: "var(--text-subtle, inherit)"
			}
		}, `Antigravity CLI${version ? ` ${version}` : ""} · Ready. Reuses your local agy sign-in (never stores API keys).`), saveError ? /* @__PURE__ */ React.createElement("p", {
			role: "alert",
			className: "buzz-field-error",
			style: { margin: 0 }
		}, saveError) : null) : /* @__PURE__ */ React.createElement("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-3, 12px)"
		} }, /* @__PURE__ */ React.createElement("p", {
			role: snap.readiness === "attention" ? "alert" : "status",
			style: {
				margin: 0,
				fontSize: "14px",
				fontWeight: 600
			}
		}, statusHeading), !checking ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: {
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
		CreateModel,
		CreateThinking,
		SettingsTab,
		ProviderDialogBody,
		ProviderDefaultControl,
		dispose() {
			catalogListeners.clear();
			settingsDrafts.clear();
			sharedCatalog = EMPTY_MODELS;
		}
	};
}
// src/index.tsx
var inject = [
	"react",
	"agents",
	"host"
];
function apply(ctx) {
	const React = ctx.react;
	const bridgePool = new AcpBridgePool(ctx.host);
	const transcriptStore = createTranscriptStore(ctx.agents.storage);
	const providerRuntime = createAntigravityProvider(ctx);
	const runner = createHarnessRunner(ctx, bridgePool, transcriptStore, void 0, providerRuntime.getDefaults);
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
	ctx.effect(() => () => {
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
	ctx.agents.register({
		id: "antigravity",
		title: "Antigravity",
		description: "Local Google Antigravity (agy acp) coding agent tied to a per-agent workspace directory and custom AGENTS.md.",
		icon: AntigravityIcon,
		supportsGuardedWake: true,
		resumes: true,
		timeoutMs: HANDOVER_TIMEOUT_MS,
		skillFolders: SKILL_FOLDERS,
		protectionUnavailable: PROTECTION_UNAVAILABLE,
		migrationWarning: MIGRATION_WARNING,
		defaults: () => ({ config: { ...DEFAULT_CONFIG } }),
		summary: (agent) => formatAgentSummary(normalizeConfig(agent.config)),
		carry: carryConfig,
		adopt: adoptCarry,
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
		CreateModel: uiViews.CreateModel,
		createModelReportsReadiness: true,
		CreateThinking: uiViews.CreateThinking,
		models: (agent) => providerRuntime.models(agent),
		tabs: [{
			id: "settings",
			title: "Settings",
			role: "settings",
			splitSettings: true,
			component: uiViews.SettingsTab
		}, createActivityTab(ctx, transcriptStore)],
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
