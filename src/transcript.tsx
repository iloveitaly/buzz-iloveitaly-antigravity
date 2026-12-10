import type {
  AgentSession,
  AgentSessions,
  AgentStore,
  AgentTab,
  AgentViewProps,
  Context,
  PanelSubviewProps,
  OpenTranscriptRequest,
  OpenTranscriptResult,
  PromptSection,
  ReactElement,
  ToolDiff,
  ToolItem,
  Transcript,
  TranscriptItem,
  TranscriptTurn,
} from "@buzz/author";
import type { AcpPermissionDecision } from "./acp-bridge.ts";
import { formatTranscriptToolTitle, normalizeToolName } from "./activity.ts";
import { parseConversationKey } from "./bindings.ts";
import { normalizeConfig, PROTECTION_UNAVAILABLE, type AntigravityConfig } from "./config.ts";
import {
  extractSentEventIdFromMcpResult,
  extractSentEventIds,
  type McpToolCallEvent,
} from "./mcp-wrapper.ts";
import { isRecord, nonEmptyString } from "./utils.ts";

export const TRANSCRIPT_STORAGE_PREFIX = "com.iloveitaly.antigravity.transcript.v1:";
export const MAX_TRANSCRIPT_TURNS = 50;
export const STANDALONE_CONVERSATION_KEY = "__standalone__";

const MAX_TOOL_TEXT_LENGTH = 16_000;
const MAX_DIFF_TEXT_LENGTH = 16_000;
const MAX_SYSTEM_SECTION_LENGTH = 16_000;
const MAX_TRANSCRIPT_BYTES_PER_AGENT = 512 * 1024;
const STREAM_NOTIFY_THROTTLE_MS = 200;
const CONVERSATION_ROW_LIMIT = 30;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const POSTING_MCP_TOOL_RE =
  /^(?:run\s+)?(?:(?:mcp_+)?buzz_+|buzz\.|buzz:\s*)(send|reply_in_subthread)$/i;
const INLINE_PROMPT_TAGS = new Set(["owner-section", "plugin-section"]);
const EVENT_PROMPT_TAGS = new Set([
  "buzz-event",
  "new-message-arrived-while-you-were-working",
  "buzz-events",
]);

export function transcriptStorageKey(agentKey: string): string {
  return `${TRANSCRIPT_STORAGE_PREFIX}${agentKey}`;
}

export type TurnTranscriptStart = Readonly<{
  agentKey: string;
  channelId: string | null;
  threadRootId: string | null | undefined;
  where?: string;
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
  fallbackReplyMessageId?: string;
}>;

export type TurnTranscriptSession = Readonly<{
  readonly turnId: string;
  recordSteer(
    input: Readonly<{
      text: string;
      triggeringEventIds?: readonly string[];
      author?: string;
      authorPubkey?: string;
    }>,
  ): void;
  recordMcpToolResult(event: McpToolCallEvent): void;
  handleUpdate(update: Record<string, unknown>): void;
  handlePermission(decision: AcpPermissionDecision): void;
  finish(result: TurnTranscriptOutcome): Promise<void>;
}>;

export type TranscriptLiveStatus = Readonly<{
  working: boolean;
  revision: number;
  activeTurns: number;
}>;

export type TranscriptReadOptions = Readonly<{
  conversationKey?: string;
  working?: boolean;
}>;

export type TranscriptStore = Readonly<{
  beginTurn(input: TurnTranscriptStart): TurnTranscriptSession;
  read(
    agentKey: string,
    signal?: AbortSignal,
    options?: TranscriptReadOptions,
  ): Promise<Transcript | undefined>;
  readLatest(
    agentKey: string,
    signal?: AbortSignal,
    options?: TranscriptReadOptions,
  ): Promise<readonly TranscriptTurn[] | undefined>;
  getLiveStatus(agentKey: string, conversationKey?: string): TranscriptLiveStatus;
  getHydratedTurns(
    agentKey: string,
  ): Readonly<{ hydrated: boolean; turns: readonly TranscriptTurn[] }>;
  ensureHydrated(agentKey: string): Promise<void>;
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
  const loose: string[] = [];
  let open: { tag: string; lines: string[] } | undefined;

  for (const line of trimmed.split(/\r?\n/)) {
    if (open) {
      if (line === `</${open.tag}>`) {
        const body = truncateText(open.lines.join("\n").trim(), MAX_SYSTEM_SECTION_LENGTH).text;
        if (body.length > 0) {
          sections.push({ tag: open.tag, body });
        }
        open = undefined;
      } else {
        open.lines.push(line);
      }
      continue;
    }

    const start = /^<([a-zA-Z][a-zA-Z0-9_-]*)(?:\s[^<>]*)?>$/.exec(line);
    if (start?.[1] && !INLINE_PROMPT_TAGS.has(start[1])) {
      open = { tag: start[1], lines: [] };
    } else {
      loose.push(line);
    }
  }

  if (open) {
    loose.push(`<${open.tag}>`, ...open.lines);
  }

  if (sections.length === 0) {
    const inlineSections: PromptSection[] = [];
    const tagRe = /<([a-zA-Z][a-zA-Z0-9_-]*)>\s*([\s\S]*?)\s*<\/\1>/g;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(trimmed)) !== null) {
      const tag = match[1];
      if (INLINE_PROMPT_TAGS.has(tag)) continue;
      const body = truncateText(match[2].trim(), MAX_SYSTEM_SECTION_LENGTH).text;
      if (body.length > 0) {
        inlineSections.push({ tag, body });
      }
    }
    if (inlineSections.length > 0) {
      return inlineSections;
    }
  }

  const rest = loose.join("\n").trim();
  if (rest.length > 0 && (sections.length > 0 || fallbackTag)) {
    sections.push({
      tag: fallbackTag ?? "text",
      body: truncateText(rest, MAX_SYSTEM_SECTION_LENGTH).text,
    });
  }

  return sections;
}

function readEventSectionRecord(
  body: string,
): Readonly<{ request: string; pubkey?: string; author?: string }> | undefined {
  const exactMatch = /^(\{[^\n]*\})\nRequest: ("[^\n]*")$/.exec(body.trim());
  if (exactMatch?.[1] && exactMatch[2]) {
    try {
      const event = JSON.parse(exactMatch[1]) as unknown;
      const request = JSON.parse(exactMatch[2]) as unknown;
      if (isRecord(event) && typeof request === "string") {
        const pubkey = nonEmptyString(event.pubkey);
        const author = nonEmptyString(event.display_name) ?? nonEmptyString(event.username);
        return { request, ...(pubkey ? { pubkey } : {}), ...(author ? { author } : {}) };
      }
    } catch {
      // Fall through to legacy parser below.
    }
  }

  try {
    const parsed = JSON.parse(body.trim()) as unknown;
    if (isRecord(parsed) && typeof parsed.content === "string") {
      // Buzz 1.0.14+ sends bare Nostr events (`kind` number, no `author`/`npub`);
      // older escaped records carry `author` or `npub` alongside `content`.
      const isCurrentEvent =
        typeof parsed.kind === "number" &&
        parsed.author === undefined &&
        parsed.npub === undefined;
      const isLegacyEscapedRecord =
        typeof parsed.author === "string" || typeof parsed.npub === "string";
      if (!isCurrentEvent && !isLegacyEscapedRecord) {
        return undefined;
      }
      const pubkey = nonEmptyString(parsed.pubkey);
      const author =
        nonEmptyString(parsed.author) ??
        nonEmptyString(parsed.display_name) ??
        nonEmptyString(parsed.username) ??
        nonEmptyString(parsed.npub);
      return {
        request: parsed.content,
        ...(pubkey ? { pubkey } : {}),
        ...(author ? { author } : {}),
      };
    }
  } catch {
    // Ignore non-JSON bodies.
  }

  return undefined;
}

function extractPromptDisplay(
  rawPromptText: string,
  sections: readonly PromptSection[],
  explicitAuthor?: string,
  explicitPubkey?: string,
): Readonly<{ text: string; author?: string; authorPubkey?: string }> {
  const contents: string[] = [];
  const authors: string[] = [];
  const pubkeys: string[] = [];

  for (const section of sections) {
    if (!EVENT_PROMPT_TAGS.has(section.tag)) continue;
    const rec = readEventSectionRecord(section.body);
    if (!rec) continue;
    if (rec.request.length > 0) contents.push(rec.request);
    if (rec.author && !authors.includes(rec.author)) authors.push(rec.author);
    if (rec.pubkey) pubkeys.push(rec.pubkey);
  }

  const author =
    explicitAuthor ?? (authors.length > 0 ? authors.join(", ") : undefined);
  const authorPubkey =
    explicitPubkey ??
    (contents.length > 0 && pubkeys.length === contents.length && new Set(pubkeys).size === 1
      ? pubkeys[0]
      : undefined);

  if (contents.length > 0) {
    return {
      text: contents.join("\n\n"),
      ...(author ? { author } : {}),
      ...(authorPubkey ? { authorPubkey } : {}),
    };
  }

  return {
    text: rawPromptText,
    ...(author ? { author } : {}),
    ...(authorPubkey ? { authorPubkey } : {}),
  };
}

function extractChannelLabelFromSections(
  sections: readonly PromptSection[],
): string | undefined {
  const ctxBody = sections.find((section) => section.tag === "context")?.body;
  if (!ctxBody) return undefined;
  const match = /^Channel:\s*(.+?)(?:\s+\(#[^)\s]+\))?$/m.exec(ctxBody);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  if (raw === "DM") return "DM";
  if (/^[0-9a-f]{16,}$/i.test(raw)) return undefined;
  return raw.startsWith("#") ? raw : `#${raw}`;
}

export function conversationKeyForTurn(
  turn: Pick<TranscriptTurn, "channelId" | "threadRootId">,
): string {
  if (!turn.channelId) return STANDALONE_CONVERSATION_KEY;
  if (typeof turn.threadRootId === "string" && turn.threadRootId.length > 0) {
    return `${turn.channelId}/${turn.threadRootId}`;
  }
  return turn.channelId;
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

function filterTurnsForConversation(
  turns: readonly TranscriptTurn[],
  conversationKey?: string,
): readonly TranscriptTurn[] {
  if (!conversationKey) return turns;
  const filtered = turns.filter((t) => conversationKeyForTurn(t) === conversationKey);
  if (filtered.length > 0 && !filtered[0].newSession && !filtered[0].continued) {
    return [{ ...filtered[0], continued: true }, ...filtered.slice(1)];
  }
  return filtered;
}

export function createTranscriptStore(storage: AgentStore): TranscriptStore {
  let turnSeq = 1;
  const activeByAgent = new Map<string, Map<string, TranscriptTurn>>();
  const persistedCacheByAgent = new Map<string, readonly TranscriptTurn[]>();
  const hydratePromisesByAgent = new Map<string, Promise<readonly TranscriptTurn[]>>();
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

  async function loadPersistedTurns(agentKey: string): Promise<readonly TranscriptTurn[]> {
    const pendingWrite = writeQueuesByAgent.get(agentKey);
    if (pendingWrite) {
      await pendingWrite.catch(() => {});
    }

    const cached = persistedCacheByAgent.get(agentKey);
    if (cached !== undefined) {
      return cached;
    }

    let inFlight = hydratePromisesByAgent.get(agentKey);
    if (!inFlight) {
      const retireGenAtStart = retireGenerationByAgent.get(agentKey) ?? 0;
      const key = transcriptStorageKey(agentKey);
      const syncRaw = storage.get(key);
      inFlight = (
        syncRaw !== null ? Promise.resolve(syncRaw) : storage.read(key)
      )
        .then((raw) => {
          const parsed = parsePersistedTurns(raw);
          if (
            (retireGenerationByAgent.get(agentKey) ?? 0) === retireGenAtStart &&
            !persistedCacheByAgent.has(agentKey)
          ) {
            persistedCacheByAgent.set(agentKey, parsed);
          }
          return persistedCacheByAgent.get(agentKey) ?? parsed;
        })
        .finally(() => {
          if (hydratePromisesByAgent.get(agentKey) === inFlight) {
            hydratePromisesByAgent.delete(agentKey);
          }
        });
      hydratePromisesByAgent.set(agentKey, inFlight);
    }

    return await inFlight;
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
      const cached = persistedCacheByAgent.get(agentKey);
      const existing = cached
        ? [...cached]
        : parsePersistedTurns(storage.get(key) ?? (await storage.read(key)));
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
      if ((retireGenerationByAgent.get(agentKey) ?? 0) === expectedRetireGen) {
        persistedCacheByAgent.set(agentKey, trimmed);
      }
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

    const promptSectionsList = parsePromptSections(input.promptText);
    const promptDisplay = extractPromptDisplay(
      input.promptText,
      promptSectionsList,
      input.author,
      input.authorPubkey,
    );

    items.push({
      id: nextItemId(),
      at: startedAt,
      type: "prompt",
      text: promptDisplay.text,
      ...(promptDisplay.author ? { author: promptDisplay.author } : {}),
      ...(promptDisplay.authorPubkey ? { authorPubkey: promptDisplay.authorPubkey } : {}),
      sections: promptSectionsList,
      steer: false,
    });

    const turn: TranscriptTurn = {
      turnId,
      channelId: input.channelId,
      threadRootId: input.threadRootId,
      ...(input.where ? { where: input.where } : {}),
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

    type PostedMessageItem = {
      id: string;
      at: number;
      type: "message";
      text: string;
      messageId?: string;
      posted?: boolean;
    };
    const toolsByCallId = new Map<string, ToolItem>();
    const rawNameByCallId = new Map<string, string>();
    const postedTextByCallId = new Map<string, string>();
    const erroredCallIds = new Set<string>();
    const replacedMessageByCallId = new Map<string, PostedMessageItem>();
    const consumedMcpByCallId = new Map<string, McpToolCallEvent>();
    const pendingMcpPostingResults: McpToolCallEvent[] = [];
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
          title: update ? formatTranscriptToolTitle(update) : "tool",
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

    function consumeMatchingMcpResult(
      toolCallId: string,
      postingToolName: string,
    ): McpToolCallEvent | undefined {
      const already = consumedMcpByCallId.get(toolCallId);
      if (already) return already;
      const targetName = postingToolName.toLowerCase();
      const idx = pendingMcpPostingResults.findIndex(
        (entry) => entry.toolName.toLowerCase() === targetName,
      );
      if (idx < 0) return undefined;
      const [matched] = pendingMcpPostingResults.splice(idx, 1);
      consumedMcpByCallId.set(toolCallId, matched);
      return matched;
    }

    function recordMcpToolResult(event: McpToolCallEvent): void {
      if (finished) return;
      if (event.toolName === "send" || event.toolName === "reply_in_subthread") {
        pendingMcpPostingResults.push(event);
      }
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

          if (nonEmptyString(update.title) || nonEmptyString(update.name)) {
            toolItem.title = formatTranscriptToolTitle(update, toolItem.title);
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

          if (isRecord(update.rawOutput) && update.rawOutput.isError === true) {
            erroredCallIds.add(toolCallId);
          }

          const knownName = rawNameByCallId.get(toolCallId) ?? toolItem.title;
          const postingMatch = POSTING_MCP_TOOL_RE.exec(knownName.trim());
          if (postingMatch && toolItem.status === "completed") {
            const consumedMcp = consumeMatchingMcpResult(toolCallId, postingMatch[1]);
            if (consumedMcp && !consumedMcp.succeeded) {
              erroredCallIds.add(toolCallId);
            }
            if (!erroredCallIds.has(toolCallId)) {
              const postedText =
                postedTextByCallId.get(toolCallId) ?? consumedMcp?.postedText;
              const messageId =
                extractSentEventIds(toolItem.output)[0] ??
                extractSentEventIdFromMcpResult(update.rawOutput) ??
                consumedMcp?.sentMessageId;
              if (postedText) {
                const existingPosted = replacedMessageByCallId.get(toolCallId);
                if (existingPosted) {
                  existingPosted.text = postedText;
                  if (messageId) existingPosted.messageId = messageId;
                } else {
                  const msgItem: PostedMessageItem = {
                    id: toolItem.id,
                    at: toolItem.at,
                    type: "message",
                    text: postedText,
                    posted: true,
                    ...(messageId ? { messageId } : {}),
                  };
                  replacedMessageByCallId.set(toolCallId, msgItem);
                  const idx = turn.items.indexOf(toolItem);
                  if (idx >= 0) {
                    turn.items[idx] = msgItem;
                  } else {
                    turn.items.push(msgItem);
                  }
                }
              }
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
      triggeringEventIds?: readonly string[];
      author?: string;
      authorPubkey?: string;
    }>): void {
      if (finished) return;
      if (steerInput.triggeringEventIds) {
        for (const id of steerInput.triggeringEventIds) {
          if (id && !turn.triggeringEventIds.includes(id)) {
            turn.triggeringEventIds.push(id);
          }
        }
      }
      const steerSections = parsePromptSections(steerInput.text);
      const steerDisplay = extractPromptDisplay(
        steerInput.text,
        steerSections,
        steerInput.author,
        steerInput.authorPubkey,
      );
      turn.items.push({
        id: nextItemId(),
        at: Date.now(),
        type: "prompt",
        text: steerDisplay.text,
        ...(steerDisplay.author ? { author: steerDisplay.author } : {}),
        ...(steerDisplay.authorPubkey ? { authorPubkey: steerDisplay.authorPubkey } : {}),
        sections: steerSections,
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
            if (result.fallbackReplyMessageId) {
              item.messageId = result.fallbackReplyMessageId;
            }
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
            ...(result.fallbackReplyMessageId
              ? { messageId: result.fallbackReplyMessageId }
              : {}),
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
      recordMcpToolResult,
      handleUpdate,
      handlePermission,
      finish,
    };
  }

  async function readTurns(
    agentKey: string,
    signal?: AbortSignal,
    options?: TranscriptReadOptions,
  ): Promise<readonly TranscriptTurn[] | undefined> {
    if (signal?.aborted) return undefined;

    const persisted = await loadPersistedTurns(agentKey);
    if (signal?.aborted) return undefined;

    const active = activeByAgent.get(agentKey);
    let combined: readonly TranscriptTurn[];
    if (!active || active.size === 0) {
      combined = persisted;
    } else {
      const seenIds = new Set(persisted.map((t) => t.turnId));
      const next = [...persisted];
      for (const liveTurn of active.values()) {
        if (!seenIds.has(liveTurn.turnId)) {
          next.push(cloneTurn(liveTurn));
        }
      }
      combined = next;
    }

    return filterTurnsForConversation(combined, options?.conversationKey);
  }

  async function read(
    agentKey: string,
    signal?: AbortSignal,
    options?: TranscriptReadOptions,
  ): Promise<Transcript | undefined> {
    const turns = await readTurns(agentKey, signal, options);
    if (!turns) return undefined;
    if (options?.conversationKey && turns.length === 0 && !options.working) {
      return undefined;
    }
    return { turns };
  }

  async function readLatest(
    agentKey: string,
    signal?: AbortSignal,
    options?: TranscriptReadOptions,
  ): Promise<readonly TranscriptTurn[] | undefined> {
    return await readTurns(agentKey, signal, options);
  }

  function getLiveStatus(
    agentKey: string,
    conversationKey?: string,
  ): TranscriptLiveStatus {
    const active = activeByAgent.get(agentKey);
    let activeCount = 0;
    if (active) {
      if (!conversationKey) {
        activeCount = active.size;
      } else {
        for (const turn of active.values()) {
          if (conversationKeyForTurn(turn) === conversationKey) {
            activeCount += 1;
          }
        }
      }
    }
    return {
      working: activeCount > 0,
      revision: revisionsByAgent.get(agentKey) ?? 0,
      activeTurns: activeCount,
    };
  }

  function getHydratedTurns(
    agentKey: string,
  ): Readonly<{ hydrated: boolean; turns: readonly TranscriptTurn[] }> {
    const persisted = persistedCacheByAgent.get(agentKey);
    const active = activeByAgent.get(agentKey);
    const activeList = active ? Array.from(active.values()) : [];
    if (persisted === undefined) {
      return { hydrated: false, turns: activeList };
    }
    if (activeList.length === 0) {
      return { hydrated: true, turns: persisted };
    }
    const seenIds = new Set(persisted.map((t) => t.turnId));
    const combined = [...persisted];
    for (const liveTurn of activeList) {
      if (!seenIds.has(liveTurn.turnId)) {
        combined.push(liveTurn);
      }
    }
    return { hydrated: true, turns: combined };
  }

  async function ensureHydrated(agentKey: string): Promise<void> {
    const wasCached = persistedCacheByAgent.has(agentKey);
    await loadPersistedTurns(agentKey);
    if (!wasCached) {
      bumpRevision(agentKey);
    }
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
    persistedCacheByAgent.set(agentKey, []);
    hydratePromisesByAgent.delete(agentKey);
    await enqueueWrite(agentKey, async () => {
      await storage.set(transcriptStorageKey(agentKey), null);
      persistedCacheByAgent.set(agentKey, []);
    });
    bumpRevision(agentKey);
  }

  function dispose(): void {
    for (const timer of notifyTimersByAgent.values()) {
      clearTimeout(timer);
    }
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
    dispose,
  };
}

type ActivityConversationRow = Readonly<{
  key: string;
  channelId: string | null;
  root?: string;
  standalone?: true;
  where?: string;
  at?: number;
  status?: "Working" | "Idle";
  hasActivity: boolean;
}>;

function shortConversationId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function formatRowTimestamp(ms: number | undefined): string | undefined {
  if (!ms || !Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return undefined;
  }
}

function formatActivityRowTitle(row: ActivityConversationRow): string {
  if (row.standalone) return "Standalone runs";
  const channelLabel = row.where || (row.channelId ? shortConversationId(row.channelId) : "Conversation");
  if (row.root) {
    return `${channelLabel} · Thread ${shortConversationId(row.root)}`;
  }
  return channelLabel;
}

function buildConversationRows(input: {
  agentKey: string;
  sessionsList: readonly AgentSession[];
  turns: readonly TranscriptTurn[];
  getConversationLabel?: (agentKey: string, conversationKey: string) => string | undefined;
  openedChannelId?: string;
}): ActivityConversationRow[] {
  const byKey = new Map<string, ActivityConversationRow>();

  for (const session of input.sessionsList) {
    const key = session.root ? `${session.channelId}/${session.root}` : session.channelId;
    const where =
      input.getConversationLabel?.(input.agentKey, key) ??
      input.getConversationLabel?.(input.agentKey, session.channelId);
    byKey.set(key, {
      key,
      channelId: session.channelId,
      ...(session.root ? { root: session.root } : {}),
      ...(where ? { where } : {}),
      ...(session.at !== undefined ? { at: session.at } : {}),
      status: session.status === "Working" ? "Working" : "Idle",
      hasActivity: true,
    });
  }

  for (const turn of input.turns) {
    const key = conversationKeyForTurn(turn);
    const isStandalone = key === STANDALONE_CONVERSATION_KEY;
    const existing = byKey.get(key);
    const turnAt = turn.endedAt ?? turn.startedAt;
    const turnWorking = turn.partial && !turn.endedAt;
    const turnLabel =
      turn.where ??
      (!isStandalone
        ? input.getConversationLabel?.(input.agentKey, key) ??
          extractChannelLabelFromSections(
            turn.items
              .filter((item): item is Extract<TranscriptItem, { type: "prompt" }> => item.type === "prompt")
              .flatMap((item) => item.sections),
          )
        : undefined);

    if (existing) {
      byKey.set(key, {
        ...existing,
        ...(existing.where ? {} : turnLabel ? { where: turnLabel } : {}),
        at: Math.max(existing.at ?? 0, turnAt),
        status: existing.status === "Working" || turnWorking ? "Working" : "Idle",
        hasActivity: true,
      });
    } else {
      byKey.set(key, {
        key,
        channelId: turn.channelId,
        ...(typeof turn.threadRootId === "string" && turn.threadRootId.length > 0
          ? { root: turn.threadRootId }
          : {}),
        ...(isStandalone ? { standalone: true as const } : {}),
        ...(turnLabel ? { where: turnLabel } : {}),
        at: turnAt,
        status: turnWorking ? "Working" : "Idle",
        hasActivity: true,
      });
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const workingDiff =
      Number(b.status === "Working") - Number(a.status === "Working");
    if (workingDiff !== 0) return workingDiff;
    const sameChannelDiff =
      Number(Boolean(input.openedChannelId && b.channelId === input.openedChannelId)) -
      Number(Boolean(input.openedChannelId && a.channelId === input.openedChannelId));
    const atDiff = (b.at ?? 0) - (a.at ?? 0);
    if (atDiff !== 0) return atDiff;
    return sameChannelDiff;
  });
}

export function createActivityTab(
  ctx: Context,
  store: TranscriptStore,
  options?: Readonly<{
    sessions?: AgentSessions;
    getConversationLabel?: (agentKey: string, conversationKey: string) => string | undefined;
  }>,
): AgentTab<AntigravityConfig> {
  const React = ctx.react;

  function readHostUi() {
    try {
      const candidate = ctx.reflect?.get?.("ui");
      if (candidate && typeof candidate === "object") {
        return candidate as Partial<NonNullable<Context["ui"]>>;
      }
    } catch {
      // Fall back to plain elements when ctx.reflect.get("ui") is unavailable.
    }
    return undefined;
  }

  function renderActionButton(
    label: string,
    ariaLabel: string,
    onClick: () => void,
  ) {
    const HostButton = readHostUi()?.Button;
    if (typeof HostButton === "function") {
      return (
        <HostButton
          type="button"
          variant="subtle"
          size="sm"
          aria-label={ariaLabel}
          onClick={onClick}
        >
          {label}
        </HostButton>
      );
    }
    return (
      <button
        type="button"
        className="buzz-button"
        aria-label={ariaLabel}
        onClick={onClick}
      >
        {label}
      </button>
    );
  }

  function renderTimestampNode(atMs: number | undefined): string | ReactElement | undefined {
    if (atMs === undefined || !Number.isFinite(atMs) || atMs <= 0) return undefined;
    const HostRelativeTime = readHostUi()?.RelativeTime;
    if (typeof HostRelativeTime === "function") {
      return <HostRelativeTime time={Math.floor(atMs / 1000)} format="short" />;
    }
    return formatRowTimestamp(atMs);
  }

  function ActivityDirectoryView(
    props: AgentViewProps<AntigravityConfig> & {
      TranscriptPanel: NonNullable<Context["agents"]["ui"]>["Transcript"];
      Subview: (props: PanelSubviewProps) => ReactElement;
      useOpenTranscript: <T>(
        conversation: AgentViewProps["conversation"],
        title: (row: T) => string,
        request?: OpenTranscriptRequest<T>,
        close?: () => void,
      ) => OpenTranscriptResult<T>;
    },
  ) {
    const {
      agent,
      conversation,
      initialTranscript,
      close,
      openConversation,
      TranscriptPanel,
      Subview,
      useOpenTranscript,
    } = props;
    const [, setTick] = React.useState(0);
    const [refreshNonce, setRefreshNonce] = React.useState(0);

    React.useEffect(() => {
      const bump = () => setTick((n) => n + 1);
      const unsubStore = store.subscribe(agent.key, bump);
      const unsubSessions = options?.sessions?.subscribe(bump);
      void store.ensureHydrated(agent.key);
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
      openedChannelId: conversation?.channelId,
    });

    const scope = normalizeConfig(agent.config).scope;
    const isInvocation = Boolean(conversation?.invocation && conversation.rootId);
    const here: ActivityConversationRow | undefined = conversation
      ? (() => {
          const threadKey = conversation.rootId
            ? `${conversation.channelId}/${conversation.rootId}`
            : undefined;
          const matched =
            (threadKey ? rows.find((row) => row.key === threadKey) : undefined) ??
            (!isInvocation ? rows.find((row) => row.key === conversation.channelId) : undefined);
          if (matched) return matched;
          const fallbackRoot =
            isInvocation || scope === "thread" ? conversation.rootId : undefined;
          const fallbackKey = fallbackRoot
            ? `${conversation.channelId}/${fallbackRoot}`
            : conversation.channelId;
          const where =
            options?.getConversationLabel?.(agent.key, fallbackKey) ??
            (!isInvocation
              ? options?.getConversationLabel?.(agent.key, conversation.channelId)
              : undefined);
          return {
            key: fallbackKey,
            channelId: conversation.channelId,
            ...(fallbackRoot ? { root: fallbackRoot } : {}),
            ...(where ? { where } : {}),
            hasActivity: false,
          };
        })()
      : undefined;

    const searching = !hydratedState.hydrated && !here?.hasActivity;
    const { open, show, back } = useOpenTranscript(
      conversation,
      formatActivityRowTitle,
      initialTranscript
        ? {
            initial: here?.hasActivity ? here : undefined,
            searching,
            opening: initialTranscript.opening,
            done: initialTranscript.done,
          }
        : undefined,
      close,
    );

    const selectedRow =
      open && (rows.find((row) => row.key === open.key) ?? (here && here.key === open.key ? here : open));
    const recentRows = rows
      .filter((row) => row.key !== here?.key)
      .slice(0, CONVERSATION_ROW_LIMIT);

    const selectedStatus = selectedRow
      ? store.getLiveStatus(agent.key, selectedRow.key)
      : undefined;
    const selectedWorking = Boolean(
      selectedRow && (selectedRow.status === "Working" || selectedStatus?.working),
    );

    const currentPlaceLabel = here?.root ? "thread" : "channel";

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

    const hostUi = readHostUi();
    const HostSettingsGroup =
      typeof hostUi?.SettingsGroup === "function" ? hostUi.SettingsGroup : undefined;
    const HostPreferenceRow =
      typeof hostUi?.PreferenceRow === "function" ? hostUi.PreferenceRow : undefined;
    const HostEmptyState =
      typeof hostUi?.EmptyState === "function" ? hostUi.EmptyState : undefined;

    const renderHereCard = () => {
      if (!here) return null;
      const hereTitle = here.hasActivity
        ? formatActivityRowTitle(here)
        : "No Antigravity session here yet";
      const hereTimeNode = here.hasActivity ? renderTimestampNode(here.at) : undefined;
      const hereSubtitle = here.hasActivity ? (
        here.status && hereTimeNode ? (
          <>
            {here.status} · Last active {hereTimeNode}
          </>
        ) : here.status ? (
          here.status
        ) : hereTimeNode ? (
          <>Last active {hereTimeNode}</>
        ) : (
          "Antigravity session"
        )
      ) : searching ? (
        "Looking for an Antigravity session…"
      ) : (
        `One starts when you mention this agent in this ${currentPlaceLabel}.`
      );
      const hereAction = here.hasActivity
        ? renderActionButton(
            "View transcript",
            `View transcript: ${formatActivityRowTitle(here)}`,
            () => show(here),
          )
        : undefined;

      if (HostSettingsGroup && HostPreferenceRow) {
        return (
          <HostSettingsGroup layout="rows">
            <HostPreferenceRow
              title={hereTitle}
              subtitle={hereSubtitle}
              trailing={hereAction}
            />
          </HostSettingsGroup>
        );
      }

      return (
        <div className="ui-card" style={{ padding: "var(--space-3, 12px)" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "var(--space-3, 12px)",
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600 }}>{hereTitle}</div>
              <div
                style={{
                  fontSize: "0.85em",
                  color: "var(--text-secondary, inherit)",
                  marginTop: "2px",
                }}
              >
                {hereSubtitle}
              </div>
            </div>
            {hereAction ? (
              <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexShrink: 0 }}>
                {hereAction}
              </div>
            ) : null}
          </div>
        </div>
      );
    };

    const renderRecentContent = () => {
      if (recentRows.length === 0) {
        if (HostEmptyState) {
          return (
            <HostEmptyState
              title={
                hydratedState.hydrated
                  ? "No other conversations yet"
                  : "Loading saved conversations…"
              }
              description={
                hydratedState.hydrated
                  ? "No other conversations saved in this app yet."
                  : undefined
              }
              level={4}
            />
          );
        }
        return (
          <div className="ui-card" style={{ padding: "var(--space-3, 12px)" }}>
            <p
              style={{
                margin: 0,
                color: "var(--text-secondary, inherit)",
              }}
            >
              {hydratedState.hydrated
                ? "No other conversations saved in this app yet."
                : "Loading saved conversations…"}
            </p>
          </div>
        );
      }

      if (HostSettingsGroup && HostPreferenceRow) {
        return (
          <HostSettingsGroup layout="rows">
            {recentRows.map((row) => {
              const rowTitle = formatActivityRowTitle(row);
              const kindLabel = row.standalone
                ? "Watch or timer"
                : row.root
                  ? `Thread ${shortConversationId(row.root)}`
                  : "Channel";
              const timeNode = renderTimestampNode(row.at);
              const subtitle = (
                <>
                  {kindLabel}
                  {row.status ? ` · ${row.status}` : null}
                  {timeNode ? <> · {timeNode}</> : null}
                </>
              );
              return (
                <HostPreferenceRow
                  key={row.key}
                  title={rowTitle}
                  subtitle={subtitle}
                  trailing={
                    <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexShrink: 0 }}>
                      {openConversation && row.channelId
                        ? renderActionButton(
                            "Open",
                            `Open conversation: ${rowTitle}`,
                            () => openConversation(row.channelId!, row.root),
                          )
                        : null}
                      {renderActionButton(
                        "View transcript",
                        `View transcript: ${rowTitle}`,
                        () => show(row),
                      )}
                    </div>
                  }
                />
              );
            })}
          </HostSettingsGroup>
        );
      }

      return (
        <div className="ui-card" style={{ padding: "var(--space-3, 12px)" }}>
          <ul
            style={{
              listStyle: "none",
              margin: 0,
              padding: 0,
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-3, 12px)",
            }}
          >
            {recentRows.map((row) => {
              const rowTitle = formatActivityRowTitle(row);
              const subtitleParts = [
                row.standalone
                  ? "Watch or timer"
                  : row.root
                    ? `Thread ${shortConversationId(row.root)}`
                    : "Channel",
                row.status,
                formatRowTimestamp(row.at),
              ].filter(Boolean);
              return (
                <li
                  key={row.key}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "var(--space-3, 12px)",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 500 }}>{rowTitle}</div>
                    <div
                      style={{
                        fontSize: "0.85em",
                        color: "var(--text-secondary, inherit)",
                        marginTop: "2px",
                      }}
                    >
                      {subtitleParts.join(" · ")}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexShrink: 0 }}>
                    {openConversation && row.channelId
                      ? renderActionButton(
                          "Open",
                          `Open conversation: ${rowTitle}`,
                          () => openConversation(row.channelId!, row.root),
                        )
                      : null}
                    {renderActionButton(
                      "View transcript",
                      `View transcript: ${rowTitle}`,
                      () => show(row),
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      );
    };

    return (
      <div
        data-buzz-ui=""
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-4, 16px)",
        }}
      >
        {here ? (
          <section
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-2, 8px)",
            }}
          >
            <h3 style={{ margin: 0, fontSize: "0.875rem", fontWeight: 600 }}>
              {`This ${currentPlaceLabel}`}
            </h3>
            {renderHereCard()}
          </section>
        ) : null}

        <section
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2, 8px)",
          }}
        >
          <h3 style={{ margin: 0, fontSize: "0.875rem", fontWeight: 600 }}>
            Recent conversations
          </h3>
          {renderRecentContent()}
        </section>

        {selectedRow ? (
          <Subview
            title={formatActivityRowTitle(selectedRow)}
            backLabel="Back to profile"
            onBack={back}
          >
            <TranscriptPanel
              key={`${agent.key}:${selectedRow.key}`}
              agent={agent}
              read={(signal) =>
                store.read(agent.key, signal, {
                  conversationKey: selectedRow.key,
                  working: selectedWorking,
                })
              }
              readLatest={(signal) =>
                store.readLatest(agent.key, signal, {
                  conversationKey: selectedRow.key,
                })
              }
              readKey={`antigravity:${agent.key}:${selectedRow.key}`}
              readAgain={`${liveStatus.revision}:${refreshNonce}`}
              onRefreshRequested={() => setRefreshNonce((n) => n + 1)}
              working={selectedWorking}
              refreshWhileWorking={true}
              reading="Loading Antigravity activity…"
              missing="No Antigravity turns are stored for this conversation on this computer."
              failed="Could not load Antigravity activity"
              openConversation={openConversation}
            />
          </Subview>
        ) : null}
      </div>
    );
  }

  function ActivityLegacyTab(props: AgentViewProps<AntigravityConfig>) {
    const { agent, initialTranscript, openConversation } = props;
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
        openConversation={openConversation}
      />
    );
  }

  function ActivityTab(props: AgentViewProps<AntigravityConfig>) {
    const ui = ctx.agents.ui;
    if (
      ui?.Transcript &&
      typeof ui.Subview === "function" &&
      typeof ui.useOpenTranscript === "function"
    ) {
      return ActivityDirectoryView({
        ...props,
        TranscriptPanel: ui.Transcript,
        Subview: ui.Subview,
        useOpenTranscript: ui.useOpenTranscript,
      });
    }

    return ActivityLegacyTab(props);
  }

  return {
    id: "activity",
    title: "Activity",
    role: "activity",
    component: ActivityTab,
  };
}
