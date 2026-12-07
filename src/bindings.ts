import type { AgentKey, AgentSession, AgentSessions, AgentStore } from "@buzz/author";
import { isRecord } from "./utils.ts";

export const SESSIONS_STORAGE_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";
export const MAX_BINDINGS_PER_AGENT = 200;

export type ConversationBinding = Readonly<{
  sessionId: string;
  workspace: string;
  cursor: string;
  updatedAt: number;
  channelId?: string;
  root?: string;
  where?: string;
  model?: string;
  effort?: string;
  contextTokens?: number;
}>;

export type ActiveConversationInfo = Readonly<{
  channelId: string;
  root?: string;
  where?: string;
  startedAt: number;
}>;

export type ConversationBindingStore = Readonly<{
  get(agentKey: AgentKey, conversationKey: string): Promise<ConversationBinding | undefined>;
  set(
    agentKey: AgentKey,
    conversationKey: string,
    binding: ConversationBinding,
  ): Promise<void>;
  delete(agentKey: AgentKey, conversationKey: string): Promise<void>;
  clearAgent(agentKey: AgentKey): Promise<void>;
  markActive(
    agentKey: AgentKey,
    conversationKey: string,
    info: ActiveConversationInfo,
  ): void;
  markInactive(agentKey: AgentKey, conversationKey: string): void;
  getConversationLabel(agentKey: AgentKey, conversationKey: string): string | undefined;
  readonly sessions: AgentSessions;
}>;

function storageKeyFor(agentKey: AgentKey): string {
  return `${SESSIONS_STORAGE_PREFIX}${agentKey}`;
}

export function parseConversationKey(
  conversationKey: string,
): Readonly<{ channelId: string; root?: string }> {
  const slash = conversationKey.indexOf("/");
  if (slash === -1) {
    return { channelId: conversationKey };
  }
  const channelId = conversationKey.slice(0, slash);
  const root = conversationKey.slice(slash + 1);
  return root.length > 0 ? { channelId, root } : { channelId };
}

function parseBindingsJson(raw: string | null): Map<string, ConversationBinding> {
  const map = new Map<string, ConversationBinding>();
  if (!raw) return map;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }

  if (!isRecord(parsed)) return map;

  const entries: Array<[string, ConversationBinding, number]> = [];
  let index = 0;
  for (const [convKey, value] of Object.entries(parsed)) {
    if (!convKey || !isRecord(value)) continue;
    const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
    const workspace = typeof value.workspace === "string" ? value.workspace : "";
    const cursor = typeof value.cursor === "string" ? value.cursor : "";
    const updatedAt =
      typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
        ? value.updatedAt
        : 0;
    if (!sessionId) continue;

    const binding: ConversationBinding = {
      sessionId,
      workspace,
      cursor,
      updatedAt,
      ...(typeof value.channelId === "string" && value.channelId.length > 0
        ? { channelId: value.channelId }
        : {}),
      ...(typeof value.root === "string" && value.root.length > 0
        ? { root: value.root }
        : {}),
      ...(typeof value.where === "string" && value.where.trim().length > 0
        ? { where: value.where.trim() }
        : {}),
      ...(typeof value.model === "string" && value.model.trim().length > 0
        ? { model: value.model.trim() }
        : {}),
      ...(typeof value.effort === "string" && value.effort.trim().length > 0
        ? { effort: value.effort.trim() }
        : {}),
      ...(typeof value.contextTokens === "number" &&
      Number.isFinite(value.contextTokens) &&
      value.contextTokens >= 0
        ? { contextTokens: value.contextTokens }
        : {}),
    };
    entries.push([convKey, binding, index++]);
  }

  // Oldest first so Map iteration order is LRU -> MRU.
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt || a[2] - b[2]);

  const start = Math.max(0, entries.length - MAX_BINDINGS_PER_AGENT);
  for (let i = start; i < entries.length; i++) {
    map.set(entries[i][0], entries[i][1]);
  }

  return map;
}

function serializeBindingsMap(map: Map<string, ConversationBinding>): string {
  const out: Record<string, ConversationBinding> = {};
  for (const [convKey, binding] of map.entries()) {
    out[convKey] = binding;
  }
  return JSON.stringify(out);
}

export function createConversationBindingStore(
  storage: AgentStore,
): ConversationBindingStore {
  const cache = new Map<AgentKey, Map<string, ConversationBinding>>();
  const writeChains = new Map<AgentKey, Promise<void>>();
  const activeByAgent = new Map<AgentKey, Map<string, ActiveConversationInfo>>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners if one throws.
      }
    }
  }

  function readSyncMap(agentKey: AgentKey): Map<string, ConversationBinding> {
    const cached = cache.get(agentKey);
    if (cached) return cached;
    return parseBindingsJson(storage.get(storageKeyFor(agentKey)));
  }

  async function ensureMap(agentKey: AgentKey): Promise<Map<string, ConversationBinding>> {
    const cached = cache.get(agentKey);
    if (cached) return cached;
    const key = storageKeyFor(agentKey);
    const raw = storage.get(key) ?? (await storage.read(key));
    const rechecked = cache.get(agentKey);
    if (rechecked) return rechecked;
    const loaded = parseBindingsJson(raw);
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

  async function get(
    agentKey: AgentKey,
    conversationKey: string,
  ): Promise<ConversationBinding | undefined> {
    const map = await ensureMap(agentKey);
    return map.get(conversationKey);
  }

  async function set(
    agentKey: AgentKey,
    conversationKey: string,
    binding: ConversationBinding,
  ): Promise<void> {
    const map = await ensureMap(agentKey);
    map.delete(conversationKey);
    map.set(conversationKey, binding);

    while (map.size > MAX_BINDINGS_PER_AGENT) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }

    const serialized = serializeBindingsMap(map);
    notify();
    try {
      await enqueueWrite(agentKey, serialized);
    } catch (err) {
      if (cache.get(agentKey) === map) {
        cache.delete(agentKey);
      }
      notify();
      throw err;
    }
  }

  async function remove(agentKey: AgentKey, conversationKey: string): Promise<void> {
    const map = await ensureMap(agentKey);
    if (!map.delete(conversationKey)) return;

    const payload = map.size === 0 ? null : serializeBindingsMap(map);
    notify();
    try {
      await enqueueWrite(agentKey, payload);
    } catch (err) {
      if (cache.get(agentKey) === map) {
        cache.delete(agentKey);
      }
      notify();
      throw err;
    }
  }

  async function clearAgent(agentKey: AgentKey): Promise<void> {
    const empty = new Map<string, ConversationBinding>();
    cache.set(agentKey, empty);
    activeByAgent.delete(agentKey);
    notify();
    await enqueueWrite(agentKey, null);
    if (cache.get(agentKey) === empty && empty.size === 0) {
      cache.delete(agentKey);
    }
  }

  function markActive(
    agentKey: AgentKey,
    conversationKey: string,
    info: ActiveConversationInfo,
  ): void {
    let agentActive = activeByAgent.get(agentKey);
    if (!agentActive) {
      agentActive = new Map();
      activeByAgent.set(agentKey, agentActive);
    }
    agentActive.set(conversationKey, info);
    notify();
  }

  function markInactive(agentKey: AgentKey, conversationKey: string): void {
    const agentActive = activeByAgent.get(agentKey);
    if (!agentActive || !agentActive.delete(conversationKey)) return;
    if (agentActive.size === 0) {
      activeByAgent.delete(agentKey);
    }
    notify();
  }

  const sessions: AgentSessions = {
    list(agentKey: AgentKey): readonly AgentSession[] {
      const result: Array<{ session: AgentSession; working: boolean }> = [];
      const activeMap = activeByAgent.get(agentKey);
      const seenKeys = new Set<string>();

      if (activeMap) {
        for (const [convKey, info] of activeMap.entries()) {
          seenKeys.add(convKey);
          result.push({
            working: true,
            session: {
              channelId: info.channelId,
              ...(info.root ? { root: info.root } : {}),
              at: info.startedAt,
              status: "Working",
            },
          });
        }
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
            ...(root ? { root } : {}),
            at: binding.updatedAt,
            status: "Idle",
          },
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

    async ready(agentKey: AgentKey, _conversation: string): Promise<void> {
      const pendingWrite = writeChains.get(agentKey);
      if (pendingWrite) {
        await pendingWrite.catch(() => {});
      }
      await ensureMap(agentKey);
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  function getConversationLabel(
    agentKey: AgentKey,
    conversationKey: string,
  ): string | undefined {
    const active = activeByAgent.get(agentKey)?.get(conversationKey)?.where;
    if (active) return active;
    const saved = readSyncMap(agentKey).get(conversationKey)?.where;
    if (saved) return saved;
    const parsed = parseConversationKey(conversationKey);
    if (parsed.root) {
      return (
        activeByAgent.get(agentKey)?.get(parsed.channelId)?.where ??
        readSyncMap(agentKey).get(parsed.channelId)?.where
      );
    }
    return undefined;
  }

  return {
    get,
    set,
    delete: remove,
    clearAgent,
    markActive,
    markInactive,
    getConversationLabel,
    sessions,
  };
}
