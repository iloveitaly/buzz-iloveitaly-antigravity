import type {
  AgentKey,
  AgentStore,
  SessionUsage,
  TokenCounts,
  UsageObservation,
} from "@buzz/author";
import { isRecord } from "./utils.ts";

export const USAGE_STORAGE_PREFIX = "com.iloveitaly.antigravity.usage.v1:";
export const MAX_USAGE_SESSIONS_PER_AGENT = 200;
const MAX_OBSERVATIONS_PER_SESSION = 200;

export type ExtractedTokenUsage = Readonly<{
  tokens: TokenCounts;
  cost?: Readonly<{ usd: number; source: string }>;
}>;

export type RecordUsageInput = Readonly<{
  agentKey: AgentKey;
  sessionId: string;
  model: string;
  usage: ExtractedTokenUsage;
  requestId?: string;
  at?: number;
  channelId?: string;
  root?: string;
  title?: string;
  wake?: string;
}>;

export type UsageStore = Readonly<{
  record(input: RecordUsageInput): Promise<void>;
  readUsage(
    agentKey: AgentKey,
    since: number,
    signal: AbortSignal,
  ): Promise<readonly SessionUsage[]>;
  clearAgent(agentKey: AgentKey): Promise<void>;
}>;

type StoredUsageSession = {
  id: string;
  revisionSeq: number;
  channelId?: string;
  root?: string;
  title?: string;
  wake?: string;
  startedAt: number;
  lastAt: number;
  observations: UsageObservation[];
};

function storageKeyFor(agentKey: AgentKey): string {
  return `${USAGE_STORAGE_PREFIX}${agentKey}`;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function pickCount(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = nonNegativeNumber(obj[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

/**
 * Extracts normalized Buzz `TokenCounts` (and optional cost) from an ACP
 * `session/prompt` result `usage` object or a token-bearing `usage_update`.
 * Returns `undefined` when no token breakdown fields are present (e.g. a
 * bare context-window `{ used, size }` notification).
 */
export function extractTokenUsage(raw: unknown): ExtractedTokenUsage | undefined {
  if (!isRecord(raw)) return undefined;

  const nested = isRecord(raw.usage) ? raw.usage : raw;
  const input = pickCount(nested, [
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
    "input",
  ]);
  const output = pickCount(nested, [
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
    "output",
  ]);
  const cacheRead = pickCount(nested, [
    "cachedReadTokens",
    "cacheReadTokens",
    "cache_read_tokens",
    "cache_read_input_tokens",
    "cacheRead",
  ]);
  const cacheWrite = pickCount(nested, [
    "cachedWriteTokens",
    "cacheWriteTokens",
    "cache_write_tokens",
    "cache_creation_input_tokens",
    "cacheWrite",
  ]);
  const cacheWrite1h = pickCount(nested, [
    "cacheWrite1h",
    "cache_write_1h_tokens",
    "cacheWrite1hTokens",
  ]);

  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    cacheWrite1h === undefined
  ) {
    return undefined;
  }

  const tokens: TokenCounts = Object.freeze({
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
  });

  let cost: Readonly<{ usd: number; source: string }> | undefined;
  const rawCost = isRecord(nested.cost) ? nested.cost : isRecord(raw.cost) ? raw.cost : undefined;
  if (rawCost) {
    const usd = pickCount(rawCost, ["usd", "amount", "totalUsd", "total_usd"]);
    if (usd !== undefined) {
      const source =
        typeof rawCost.source === "string" && rawCost.source.trim().length > 0
          ? rawCost.source.trim()
          : "antigravity";
      cost = Object.freeze({ usd, source });
    }
  } else {
    const directUsd = pickCount(nested, ["costUsd", "cost_usd", "totalCostUsd", "total_cost_usd"]);
    if (directUsd !== undefined) {
      cost = Object.freeze({ usd: directUsd, source: "antigravity" });
    }
  }

  return Object.freeze({
    tokens,
    ...(cost ? { cost } : {}),
  });
}

function parseObservation(value: unknown): UsageObservation | undefined {
  if (!isRecord(value)) return undefined;
  const at = nonNegativeNumber(value.at);
  const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : "";
  if (at === undefined || !model || !isRecord(value.tokens)) return undefined;

  const input = nonNegativeNumber(value.tokens.input);
  const prompt = nonNegativeNumber(value.tokens.prompt);
  const output = nonNegativeNumber(value.tokens.output);
  const cacheRead = nonNegativeNumber(value.tokens.cacheRead);
  const cacheWrite = nonNegativeNumber(value.tokens.cacheWrite);
  const cacheWrite1h = nonNegativeNumber(value.tokens.cacheWrite1h);
  if (
    input === undefined &&
    prompt === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    cacheWrite1h === undefined
  ) {
    return undefined;
  }

  const tokens: TokenCounts = Object.freeze({
    ...(input !== undefined ? { input } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
  });

  let cost: Readonly<{ usd: number; source: string }> | undefined;
  if (isRecord(value.cost)) {
    const usd = nonNegativeNumber(value.cost.usd);
    const source =
      typeof value.cost.source === "string" && value.cost.source.trim()
        ? value.cost.source.trim()
        : undefined;
    if (usd !== undefined && source) {
      cost = Object.freeze({ usd, source });
    }
  }

  const requestId =
    typeof value.requestId === "string" && value.requestId.trim()
      ? value.requestId.trim()
      : undefined;

  return Object.freeze({
    ...(requestId ? { requestId } : {}),
    at,
    model,
    tokens,
    ...(cost ? { cost } : {}),
  });
}

function parseUsageMap(raw: string | null): Map<string, StoredUsageSession> {
  const map = new Map<string, StoredUsageSession>();
  if (!raw) return map;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!isRecord(parsed)) return map;

  const entries: StoredUsageSession[] = [];
  for (const [id, value] of Object.entries(parsed)) {
    if (!id || !isRecord(value) || !Array.isArray(value.observations)) continue;
    const observations: UsageObservation[] = [];
    for (const rawObs of value.observations) {
      const obs = parseObservation(rawObs);
      if (obs) observations.push(obs);
    }
    if (observations.length === 0) continue;
    const startedAt =
      nonNegativeNumber(value.startedAt) ?? observations[0].at;
    const lastAt =
      nonNegativeNumber(value.lastAt) ?? observations[observations.length - 1].at;
    const revisionSeq =
      typeof value.revisionSeq === "number" &&
      Number.isInteger(value.revisionSeq) &&
      value.revisionSeq >= 1
        ? value.revisionSeq
        : observations.length;

    entries.push({
      id,
      revisionSeq,
      ...(typeof value.channelId === "string" && value.channelId
        ? { channelId: value.channelId }
        : {}),
      ...(typeof value.root === "string" && value.root ? { root: value.root } : {}),
      ...(typeof value.title === "string" && value.title.trim()
        ? { title: value.title.trim() }
        : {}),
      ...(typeof value.wake === "string" && value.wake.trim()
        ? { wake: value.wake.trim() }
        : {}),
      startedAt,
      lastAt,
      observations: observations.slice(-MAX_OBSERVATIONS_PER_SESSION),
    });
  }

  // Oldest first so Map order is LRU -> MRU.
  entries.sort((a, b) => a.lastAt - b.lastAt);
  const start = Math.max(0, entries.length - MAX_USAGE_SESSIONS_PER_AGENT);
  for (let i = start; i < entries.length; i++) {
    map.set(entries[i].id, entries[i]);
  }
  return map;
}

function serializeUsageMap(map: Map<string, StoredUsageSession>): string {
  const out: Record<string, StoredUsageSession> = {};
  for (const [id, session] of map.entries()) {
    out[id] = session;
  }
  return JSON.stringify(out);
}

function toSessionUsage(session: StoredUsageSession): SessionUsage {
  return Object.freeze({
    id: session.id,
    revision: `v1:${session.revisionSeq}:${session.lastAt}`,
    gaps: Object.freeze([]),
    ...(session.channelId ? { channelId: session.channelId } : {}),
    ...(session.root ? { root: session.root } : {}),
    ...(session.title ? { title: session.title } : {}),
    ...(session.wake ? { wake: session.wake } : {}),
    startedAt: session.startedAt,
    lastAt: session.lastAt,
    observations: Object.freeze(session.observations.slice()),
  });
}

export function createUsageStore(storage: AgentStore): UsageStore {
  const cache = new Map<AgentKey, Map<string, StoredUsageSession>>();
  const writeChains = new Map<AgentKey, Promise<void>>();

  async function ensureMap(agentKey: AgentKey): Promise<Map<string, StoredUsageSession>> {
    const cached = cache.get(agentKey);
    if (cached) return cached;
    const key = storageKeyFor(agentKey);
    const raw = storage.get(key) ?? (await storage.read(key));
    const rechecked = cache.get(agentKey);
    if (rechecked) return rechecked;
    const loaded = parseUsageMap(raw);
    cache.set(agentKey, loaded);
    return loaded;
  }

  function enqueueWrite(agentKey: AgentKey, value: string | null): Promise<void> {
    const key = storageKeyFor(agentKey);
    const prev = writeChains.get(agentKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => storage.set(key, value));
    writeChains.set(agentKey, next);
    const cleanup = () => {
      if (writeChains.get(agentKey) === next) {
        writeChains.delete(agentKey);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  async function record(input: RecordUsageInput): Promise<void> {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return;
    const model = input.model.trim() || "antigravity";
    const at = input.at ?? Date.now();
    const observation: UsageObservation = Object.freeze({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      at,
      model,
      tokens: input.usage.tokens,
      ...(input.usage.cost ? { cost: input.usage.cost } : {}),
    });

    const map = await ensureMap(input.agentKey);
    const existing = map.get(sessionId);
    let updated: StoredUsageSession;
    if (existing) {
      map.delete(sessionId);
      const nextObs = [...existing.observations, observation].slice(
        -MAX_OBSERVATIONS_PER_SESSION,
      );
      updated = {
        ...existing,
        revisionSeq: existing.revisionSeq + 1,
        ...(input.channelId && !existing.channelId ? { channelId: input.channelId } : {}),
        ...(input.root && !existing.root ? { root: input.root } : {}),
        ...(input.title && !existing.title ? { title: input.title } : {}),
        ...(input.wake && !existing.wake ? { wake: input.wake } : {}),
        startedAt: Math.min(existing.startedAt, at),
        lastAt: Math.max(existing.lastAt, at),
        observations: nextObs,
      };
    } else {
      updated = {
        id: sessionId,
        revisionSeq: 1,
        ...(input.channelId ? { channelId: input.channelId } : {}),
        ...(input.root ? { root: input.root } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.wake ? { wake: input.wake } : {}),
        startedAt: at,
        lastAt: at,
        observations: [observation],
      };
    }

    map.set(sessionId, updated);
    while (map.size > MAX_USAGE_SESSIONS_PER_AGENT) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }

    const serialized = serializeUsageMap(map);
    try {
      await enqueueWrite(input.agentKey, serialized);
    } catch {
      // Best-effort usage persistence; never fail a turn over usage recording.
    }
  }

  async function readUsage(
    agentKey: AgentKey,
    since: number,
    signal: AbortSignal,
  ): Promise<readonly SessionUsage[]> {
    signal.throwIfAborted();
    const map = await ensureMap(agentKey);
    signal.throwIfAborted();

    const threshold =
      typeof since === "number" && Number.isFinite(since) ? since : 0;
    const snapshots: SessionUsage[] = [];
    for (const session of map.values()) {
      if (session.lastAt >= threshold) {
        snapshots.push(toSessionUsage(session));
      }
    }
    return Object.freeze(snapshots);
  }

  async function clearAgent(agentKey: AgentKey): Promise<void> {
    const empty = new Map<string, StoredUsageSession>();
    cache.set(agentKey, empty);
    await enqueueWrite(agentKey, null);
    if (cache.get(agentKey) === empty && empty.size === 0) {
      cache.delete(agentKey);
    }
  }

  return {
    record,
    readUsage,
    clearAgent,
  };
}
