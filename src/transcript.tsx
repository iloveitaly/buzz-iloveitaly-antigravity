import type {
  AgentStore,
  AgentTab,
  AgentViewProps,
  Context,
  PromptSection,
  ToolDiff,
  ToolItem,
  Transcript,
  TranscriptItem,
  TranscriptTurn,
} from "@buzz/author";
import type { AcpPermissionDecision } from "./acp-bridge.ts";
import { normalizeToolName } from "./activity.ts";
import { PROTECTION_UNAVAILABLE, type AntigravityConfig } from "./config.ts";
import { isRecord, nonEmptyString } from "./utils.ts";

export const TRANSCRIPT_STORAGE_PREFIX = "com.iloveitaly.antigravity.transcript.v1:";
export const MAX_TRANSCRIPT_TURNS = 50;

const MAX_TOOL_TEXT_LENGTH = 16_000;
const MAX_DIFF_TEXT_LENGTH = 16_000;
const MAX_SYSTEM_SECTION_LENGTH = 16_000;
const MAX_TRANSCRIPT_BYTES_PER_AGENT = 512 * 1024;
const STREAM_NOTIFY_THROTTLE_MS = 200;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const POSTING_MCP_TOOL_RE = /^(?:run\s+)?mcp_+(?:buzz)_+(?:send|reply_in_subthread)$/i;

export function transcriptStorageKey(agentKey: string): string {
  return `${TRANSCRIPT_STORAGE_PREFIX}${agentKey}`;
}

export type TurnTranscriptStart = Readonly<{
  agentKey: string;
  channelId: string | null;
  threadRootId: string | null | undefined;
  source?: string;
  triggeringEventIds?: readonly string[];
  sessionId?: string;
  newSession: boolean;
  continued?: boolean;
  config?: readonly string[];
  systemPrompt?: string;
  promptText: string;
  author?: string;
  authorPubkey?: string;
}>;

export type TurnTranscriptOutcome = Readonly<{
  outcome: "completed" | "stopped" | "error";
  stopReason?: string;
  error?: string;
  fallbackReplyPosted?: string;
}>;

export type TurnTranscriptSession = Readonly<{
  readonly turnId: string;
  recordSteer(input: Readonly<{ text: string; author?: string; authorPubkey?: string }>): void;
  handleUpdate(update: Record<string, unknown>): void;
  handlePermission(decision: AcpPermissionDecision): void;
  finish(result: TurnTranscriptOutcome): Promise<void>;
}>;

export type TranscriptLiveStatus = Readonly<{
  working: boolean;
  revision: number;
  activeTurns: number;
}>;

export type TranscriptStore = Readonly<{
  beginTurn(input: TurnTranscriptStart): TurnTranscriptSession;
  read(agentKey: string, signal?: AbortSignal): Promise<Transcript | undefined>;
  readLatest(
    agentKey: string,
    signal?: AbortSignal,
  ): Promise<readonly TranscriptTurn[] | undefined>;
  getLiveStatus(agentKey: string): TranscriptLiveStatus;
  subscribe(agentKey: string, listener: () => void): () => void;
  retire(agentKey: string): Promise<void>;
  dispose(): void;
}>;

function truncateText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, limit)}…`,
    truncated: true,
  };
}

function formatStructuredText(
  value: unknown,
  limit = MAX_TOOL_TEXT_LENGTH,
): { text: string; truncated: boolean } {
  if (value === undefined || value === null) {
    return { text: "", truncated: false };
  }
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value, null, 2);
    } catch {
      raw = String(value);
    }
  }
  return truncateText(raw, limit);
}

function parsePromptSections(text: string, fallbackTag?: string): PromptSection[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const sections: PromptSection[] = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9_-]*)>\s*([\s\S]*?)\s*<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(trimmed)) !== null) {
    const tag = match[1];
    const body = truncateText(match[2].trim(), MAX_SYSTEM_SECTION_LENGTH).text;
    if (body.length > 0) {
      sections.push({ tag, body });
    }
  }

  if (sections.length === 0 && fallbackTag) {
    sections.push({
      tag: fallbackTag,
      body: truncateText(trimmed, MAX_SYSTEM_SECTION_LENGTH).text,
    });
  }

  return sections;
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = isRecord(update.content) ? update.content : undefined;
  if (content && content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (typeof update.text === "string") {
    return update.text;
  }
  return "";
}

function extractDiff(item: Record<string, unknown>): ToolDiff | undefined {
  if (item.type !== "diff") return undefined;
  const diffPath = nonEmptyString(item.path);
  if (!diffPath) return undefined;
  const rawNewText =
    typeof item.newText === "string"
      ? item.newText
      : typeof item.new_text === "string"
        ? item.new_text
        : "";
  const rawOldText =
    typeof item.oldText === "string"
      ? item.oldText
      : typeof item.old_text === "string"
        ? item.old_text
        : undefined;
  const newText = truncateText(rawNewText, MAX_DIFF_TEXT_LENGTH).text;
  const oldText =
    rawOldText !== undefined
      ? truncateText(rawOldText, MAX_DIFF_TEXT_LENGTH).text
      : undefined;
  return oldText !== undefined
    ? { path: diffPath, oldText, newText }
    : { path: diffPath, newText };
}

function extractContentTextAndDiffs(content: unknown): {
  texts: string[];
  diffs: ToolDiff[];
} {
  const texts: string[] = [];
  const diffs: ToolDiff[] = [];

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

  return { texts, diffs };
}

function addUniquePath(paths: string[], candidate: unknown): void {
  const p = nonEmptyString(candidate);
  if (p && !paths.includes(p)) {
    paths.push(p);
  }
}

function collectInputPaths(paths: string[], input: unknown): void {
  if (!isRecord(input)) return;
  for (const key of ["file_path", "filePath", "path", "target_file", "filename"]) {
    addUniquePath(paths, input[key]);
  }
}

function cloneTurn(turn: TranscriptTurn): TranscriptTurn {
  return JSON.parse(JSON.stringify(turn)) as TranscriptTurn;
}

function parsePersistedTurns(raw: string | null): TranscriptTurn[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.turns)
        ? parsed.turns
        : [];
    return list.filter(
      (entry): entry is TranscriptTurn =>
        isRecord(entry) &&
        typeof entry.turnId === "string" &&
        typeof entry.startedAt === "number" &&
        Array.isArray(entry.items),
    );
  } catch {
    return [];
  }
}

function serializePersistedTurns(turns: readonly TranscriptTurn[]): string {
  return JSON.stringify({ version: 1, turns });
}

export function createTranscriptStore(storage: AgentStore): TranscriptStore {
  let turnSeq = 1;
  const activeByAgent = new Map<string, Map<string, TranscriptTurn>>();
  const revisionsByAgent = new Map<string, number>();
  const listenersByAgent = new Map<string, Set<() => void>>();
  const writeQueuesByAgent = new Map<string, Promise<void>>();
  const retireGenerationByAgent = new Map<string, number>();
  const notifyTimersByAgent = new Map<string, ReturnType<typeof setTimeout>>();

  function bumpRevision(agentKey: string): void {
    const pendingTimer = notifyTimersByAgent.get(agentKey);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      notifyTimersByAgent.delete(agentKey);
    }
    revisionsByAgent.set(agentKey, (revisionsByAgent.get(agentKey) ?? 0) + 1);
    const listeners = listenersByAgent.get(agentKey);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners.
      }
    }
  }

  function scheduleRevisionBump(agentKey: string): void {
    if (notifyTimersByAgent.has(agentKey)) return;
    const timer = setTimeout(() => {
      notifyTimersByAgent.delete(agentKey);
      bumpRevision(agentKey);
    }, STREAM_NOTIFY_THROTTLE_MS);
    notifyTimersByAgent.set(agentKey, timer);
  }

  function enqueueWrite(agentKey: string, task: () => Promise<void>): Promise<void> {
    const prev = writeQueuesByAgent.get(agentKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    writeQueuesByAgent.set(agentKey, next);
    const cleanup = () => {
      if (writeQueuesByAgent.get(agentKey) === next) {
        writeQueuesByAgent.delete(agentKey);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  function persistTurn(
    agentKey: string,
    completedTurn: TranscriptTurn,
    expectedRetireGen: number,
  ): Promise<void> {
    const snapshot = cloneTurn(completedTurn);
    return enqueueWrite(agentKey, async () => {
      if ((retireGenerationByAgent.get(agentKey) ?? 0) !== expectedRetireGen) {
        return;
      }
      const key = transcriptStorageKey(agentKey);
      const existing = parsePersistedTurns(await storage.read(key));
      const idx = existing.findIndex((t) => t.turnId === snapshot.turnId);
      if (idx >= 0) {
        existing[idx] = snapshot;
      } else {
        existing.push(snapshot);
      }
      const trimmed =
        existing.length > MAX_TRANSCRIPT_TURNS
          ? existing.slice(existing.length - MAX_TRANSCRIPT_TURNS)
          : existing;
      let serialized = serializePersistedTurns(trimmed);
      while (serialized.length > MAX_TRANSCRIPT_BYTES_PER_AGENT && trimmed.length > 1) {
        trimmed.shift();
        serialized = serializePersistedTurns(trimmed);
      }
      await storage.set(key, serialized);
    });
  }

  function beginTurn(input: TurnTranscriptStart): TurnTranscriptSession {
    const turnRetireGen = retireGenerationByAgent.get(input.agentKey) ?? 0;
    const startedAt = Date.now();
    const turnId = `turn-${startedAt}-${turnSeq++}`;
    let itemSeq = 1;
    const nextItemId = () => `${turnId}-item-${itemSeq++}`;

    const items: TranscriptItem[] = [];
    if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
      const sections = parsePromptSections(input.systemPrompt, "system");
      if (sections.length > 0) {
        items.push({
          id: nextItemId(),
          at: startedAt,
          type: "system",
          sections,
        });
      }
    }

    items.push({
      id: nextItemId(),
      at: startedAt,
      type: "prompt",
      text: input.promptText,
      ...(input.author ? { author: input.author } : {}),
      ...(input.authorPubkey ? { authorPubkey: input.authorPubkey } : {}),
      sections: parsePromptSections(input.promptText),
      steer: false,
    });

    const turn: TranscriptTurn = {
      turnId,
      channelId: input.channelId,
      threadRootId: input.threadRootId,
      ...(input.source ? { source: input.source } : {}),
      triggeringEventIds: [...(input.triggeringEventIds ?? [])],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      newSession: input.newSession,
      ...(input.continued !== undefined ? { continued: input.continued } : {}),
      config: [...(input.config ?? [])],
      startedAt,
      partial: true,
      items,
    };

    const toolsByCallId = new Map<string, ToolItem>();
    const rawNameByCallId = new Map<string, string>();
    const postedTextByCallId = new Map<string, string>();
    const emittedPostedCallIds = new Set<string>();
    let finished = false;

    let agentActive = activeByAgent.get(input.agentKey);
    if (!agentActive) {
      agentActive = new Map();
      activeByAgent.set(input.agentKey, agentActive);
    }
    agentActive.set(turnId, turn);
    bumpRevision(input.agentKey);

    function ensureToolItem(
      toolCallId: string,
      update?: Record<string, unknown>,
    ): ToolItem {
      let existing = toolsByCallId.get(toolCallId);
      if (!existing) {
        const at = Date.now();
        existing = {
          id: nextItemId(),
          at,
          type: "tool",
          toolCallId,
          title:
            (update ? nonEmptyString(update.title) : undefined) ??
            (update ? normalizeToolName(update) : undefined) ??
            "tool",
          kind: (update ? nonEmptyString(update.kind) : undefined) ?? "other",
          status: (update ? nonEmptyString(update.status) : undefined) ?? "in_progress",
          input: "",
          output: "",
          diffs: [],
          paths: [],
          truncated: false,
        };
        toolsByCallId.set(toolCallId, existing);
        turn.items.push(existing);
      }
      return existing;
    }

    function handleUpdate(update: Record<string, unknown>): void {
      if (finished) return;
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      let changed = false;

      switch (kind) {
        case "agent_thought_chunk": {
          const text = extractChunkText(update);
          if (!text) break;
          const last = turn.items[turn.items.length - 1];
          if (last && last.type === "thought") {
            last.text += text;
          } else {
            turn.items.push({
              id: nextItemId(),
              at: Date.now(),
              type: "thought",
              text,
            });
          }
          changed = true;
          break;
        }

        case "agent_message_chunk": {
          const text = extractChunkText(update);
          if (!text) break;
          const last = turn.items[turn.items.length - 1];
          if (last && last.type === "message" && !last.posted) {
            last.text += text;
          } else {
            turn.items.push({
              id: nextItemId(),
              at: Date.now(),
              type: "message",
              text,
            });
          }
          changed = true;
          break;
        }

        case "tool_call":
        case "tool_call_update": {
          const toolCallId =
            nonEmptyString(update.toolCallId) ?? `call-${itemSeq}`;
          const toolItem = ensureToolItem(toolCallId, update);

          const rawToolName =
            nonEmptyString(update.name) ?? nonEmptyString(update.title);
          if (rawToolName) {
            rawNameByCallId.set(toolCallId, rawToolName);
          }

          const title = nonEmptyString(update.title);
          if (title) {
            toolItem.title = title;
          } else if (nonEmptyString(update.name) && toolItem.title === "tool") {
            toolItem.title = normalizeToolName(update);
          }

          const toolKind = nonEmptyString(update.kind);
          if (toolKind) {
            toolItem.kind = toolKind;
          }

          const status = nonEmptyString(update.status);
          if (status) {
            toolItem.status = status;
            if (TERMINAL_TOOL_STATUSES.has(status) && toolItem.completedAt === undefined) {
              toolItem.completedAt = Date.now();
            }
          }

          const rawInput =
            update.rawInput !== undefined
              ? update.rawInput
              : update.args !== undefined
                ? update.args
                : undefined;
          if (rawInput !== undefined) {
            const formatted = formatStructuredText(rawInput);
            if (formatted.text.length > 0) {
              toolItem.input = formatted.text;
              if (formatted.truncated) toolItem.truncated = true;
            }
            collectInputPaths(toolItem.paths, rawInput);
            if (isRecord(rawInput) && nonEmptyString(rawInput.text)) {
              postedTextByCallId.set(toolCallId, String(rawInput.text));
            }
          }

          if (Array.isArray(update.locations)) {
            for (const loc of update.locations) {
              if (isRecord(loc)) {
                addUniquePath(toolItem.paths, loc.path);
              }
            }
          }

          const { texts, diffs } = extractContentTextAndDiffs(update.content);
          for (const diff of diffs) {
            const existingIdx = toolItem.diffs.findIndex((d) => d.path === diff.path);
            if (existingIdx >= 0) {
              toolItem.diffs[existingIdx] = diff;
            } else {
              toolItem.diffs.push(diff);
            }
            addUniquePath(toolItem.paths, diff.path);
          }

          if (texts.length > 0) {
            const formatted = truncateText(texts.join("\n"), MAX_TOOL_TEXT_LENGTH);
            toolItem.output = formatted.text;
            if (formatted.truncated) toolItem.truncated = true;
          } else if (update.rawOutput !== undefined) {
            const formatted = formatStructuredText(update.rawOutput);
            if (formatted.text.length > 0) {
              toolItem.output = formatted.text;
              if (formatted.truncated) toolItem.truncated = true;
            }
          }

          const knownName = rawNameByCallId.get(toolCallId) ?? toolItem.title;
          if (
            toolItem.status === "completed" &&
            !emittedPostedCallIds.has(toolCallId) &&
            POSTING_MCP_TOOL_RE.test(knownName)
          ) {
            const postedText = postedTextByCallId.get(toolCallId);
            if (postedText) {
              emittedPostedCallIds.add(toolCallId);
              turn.items.push({
                id: nextItemId(),
                at: Date.now(),
                type: "message",
                text: postedText,
                posted: true,
              });
            }
          }

          changed = true;
          break;
        }

        case "plan": {
          const rawEntries = Array.isArray(update.entries) ? update.entries : [];
          const entries = rawEntries
            .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.content === "string")
            .map((e) => ({
              content: e.content as string,
              status: nonEmptyString(e.status) ?? "pending",
            }));
          if (entries.length === 0) break;

          const last = turn.items[turn.items.length - 1];
          if (last && last.type === "plan") {
            last.at = Date.now();
            last.entries = entries;
          } else {
            turn.items.push({
              id: nextItemId(),
              at: Date.now(),
              type: "plan",
              entries,
            });
          }
          changed = true;
          break;
        }

        case "usage_update": {
          if (
            typeof update.used === "number" &&
            Number.isFinite(update.used) &&
            typeof update.size === "number" &&
            Number.isFinite(update.size) &&
            update.size > 0
          ) {
            turn.context = { used: update.used, size: update.size };
            changed = true;
          }
          break;
        }

        default:
          break;
      }

      if (changed) {
        if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
          scheduleRevisionBump(input.agentKey);
        } else {
          bumpRevision(input.agentKey);
        }
      }
    }

    function handlePermission(decision: AcpPermissionDecision): void {
      if (finished) return;
      const toolCall = decision.toolCall;
      const toolCallId = nonEmptyString(toolCall?.toolCallId);
      if (!toolCallId) return;

      const toolItem = ensureToolItem(toolCallId, toolCall);
      toolItem.permission = {
        options: decision.options.map((o) => nonEmptyString(o.name) ?? o.optionId),
        outcome: decision.selectedOptionId ?? decision.outcome,
      };
      bumpRevision(input.agentKey);
    }

    function recordSteer(steerInput: Readonly<{
      text: string;
      author?: string;
      authorPubkey?: string;
    }>): void {
      if (finished) return;
      turn.items.push({
        id: nextItemId(),
        at: Date.now(),
        type: "prompt",
        text: steerInput.text,
        ...(steerInput.author ? { author: steerInput.author } : {}),
        ...(steerInput.authorPubkey ? { authorPubkey: steerInput.authorPubkey } : {}),
        sections: parsePromptSections(steerInput.text),
        steer: true,
      });
      bumpRevision(input.agentKey);
    }

    async function finish(result: TurnTranscriptOutcome): Promise<void> {
      if (finished) return;
      finished = true;

      const endedAt = Date.now();
      turn.endedAt = endedAt;
      turn.partial = false;
      turn.outcome = result.outcome;
      if (result.stopReason !== undefined) {
        turn.stopReason = result.stopReason;
      }
      if (result.error !== undefined) {
        turn.error = result.error;
      }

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
        if (!marked) {
          turn.items.push({
            id: nextItemId(),
            at: endedAt,
            type: "message",
            text: result.fallbackReplyPosted,
            posted: true,
          });
        }
      }

      if (result.outcome === "stopped" || result.outcome === "error") {
        const finalStatus = result.outcome === "stopped" ? "cancelled" : "failed";
        for (const toolItem of toolsByCallId.values()) {
          if (!TERMINAL_TOOL_STATUSES.has(toolItem.status)) {
            toolItem.status = finalStatus;
            toolItem.completedAt = endedAt;
          }
        }
      }

      try {
        if ((retireGenerationByAgent.get(input.agentKey) ?? 0) === turnRetireGen) {
          await persistTurn(input.agentKey, turn, turnRetireGen);
        }
      } finally {
        const active = activeByAgent.get(input.agentKey);
        if (active) {
          active.delete(turnId);
          if (active.size === 0) {
            activeByAgent.delete(input.agentKey);
          }
        }
        bumpRevision(input.agentKey);
      }
    }

    return {
      turnId,
      recordSteer,
      handleUpdate,
      handlePermission,
      finish,
    };
  }

  async function readTurns(
    agentKey: string,
    signal?: AbortSignal,
  ): Promise<readonly TranscriptTurn[] | undefined> {
    if (signal?.aborted) return undefined;

    const pendingWrite = writeQueuesByAgent.get(agentKey);
    if (pendingWrite) {
      await pendingWrite.catch(() => {});
    }
    if (signal?.aborted) return undefined;

    const persisted = parsePersistedTurns(
      await storage.read(transcriptStorageKey(agentKey)),
    );
    if (signal?.aborted) return undefined;

    const active = activeByAgent.get(agentKey);
    if (!active || active.size === 0) {
      return persisted;
    }

    const seenIds = new Set(persisted.map((t) => t.turnId));
    const combined = [...persisted];
    for (const liveTurn of active.values()) {
      if (!seenIds.has(liveTurn.turnId)) {
        combined.push(cloneTurn(liveTurn));
      }
    }
    return combined;
  }

  async function read(
    agentKey: string,
    signal?: AbortSignal,
  ): Promise<Transcript | undefined> {
    const turns = await readTurns(agentKey, signal);
    if (!turns) return undefined;
    return { turns };
  }

  async function readLatest(
    agentKey: string,
    signal?: AbortSignal,
  ): Promise<readonly TranscriptTurn[] | undefined> {
    return await readTurns(agentKey, signal);
  }

  function getLiveStatus(agentKey: string): TranscriptLiveStatus {
    const activeCount = activeByAgent.get(agentKey)?.size ?? 0;
    return {
      working: activeCount > 0,
      revision: revisionsByAgent.get(agentKey) ?? 0,
      activeTurns: activeCount,
    };
  }

  function subscribe(agentKey: string, listener: () => void): () => void {
    let set = listenersByAgent.get(agentKey);
    if (!set) {
      set = new Set();
      listenersByAgent.set(agentKey, set);
    }
    set.add(listener);
    return () => {
      const current = listenersByAgent.get(agentKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        listenersByAgent.delete(agentKey);
      }
    };
  }

  async function retire(agentKey: string): Promise<void> {
    retireGenerationByAgent.set(
      agentKey,
      (retireGenerationByAgent.get(agentKey) ?? 0) + 1,
    );
    activeByAgent.delete(agentKey);
    await enqueueWrite(agentKey, async () => {
      await storage.set(transcriptStorageKey(agentKey), null);
    });
    bumpRevision(agentKey);
  }

  function dispose(): void {
    for (const timer of notifyTimersByAgent.values()) {
      clearTimeout(timer);
    }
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
    dispose,
  };
}

export function createActivityTab(
  ctx: Context,
  store: TranscriptStore,
): AgentTab<AntigravityConfig> {
  const React = ctx.react;

  function ActivityTab(props: AgentViewProps<AntigravityConfig>) {
    const { agent, initialTranscript } = props;
    const [, setTick] = React.useState(0);
    const [refreshNonce, setRefreshNonce] = React.useState(0);

    React.useEffect(() => {
      return store.subscribe(agent.key, () => {
        setTick((n) => n + 1);
      });
    }, [agent.key]);

    React.useEffect(() => {
      if (initialTranscript) {
        initialTranscript.done();
      }
    }, [initialTranscript?.opening]);

    const liveStatus = store.getLiveStatus(agent.key);

    if (agent.protection) {
      return (
        <div
          data-buzz-ui=""
          style={{
            padding: "var(--space-4, 16px)",
            color: "var(--text-secondary, inherit)",
          }}
        >
          <p>{PROTECTION_UNAVAILABLE}</p>
        </div>
      );
    }

    const TranscriptPanel = ctx.agents.ui?.Transcript;
    if (!TranscriptPanel) {
      const persistedCount = parsePersistedTurns(
        ctx.agents.storage.get(transcriptStorageKey(agent.key)),
      ).length;
      const totalCount = persistedCount + liveStatus.activeTurns;
      return (
        <div
          data-buzz-ui=""
          style={{
            padding: "var(--space-4, 16px)",
            color: "var(--text-secondary, inherit)",
          }}
        >
          <p style={{ margin: 0, fontWeight: 600 }}>
            Activity transcript viewer is unavailable in this version of Buzz.
          </p>
          <p style={{ margin: "var(--space-2, 8px) 0 0" }}>
            {liveStatus.working
              ? "Antigravity is currently running a turn."
              : totalCount > 0
                ? `${totalCount} recent Antigravity ${totalCount === 1 ? "turn is" : "turns are"} recorded in plugin storage.`
                : "No Antigravity activity recorded yet."}
          </p>
        </div>
      );
    }

    return (
      <TranscriptPanel
        agent={agent}
        read={(signal) => store.read(agent.key, signal)}
        readLatest={(signal) => store.readLatest(agent.key, signal)}
        readKey={`antigravity:${agent.key}`}
        readAgain={`${liveStatus.revision}:${refreshNonce}`}
        onRefreshRequested={() => setRefreshNonce((n) => n + 1)}
        working={liveStatus.working}
        refreshWhileWorking={true}
        reading="Loading Antigravity activity…"
        missing="No Antigravity activity recorded yet."
        failed="Could not load Antigravity activity."
      />
    );
  }

  return {
    id: "activity",
    title: "Activity",
    role: "activity",
    component: ActivityTab,
  };
}
