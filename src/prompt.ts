import type {
  Delivery,
  HarnessConversation,
  HarnessKit,
} from "@buzz/author";
import type { AntigravityConfig } from "./config.ts";
import { isRecord } from "./utils.ts";

export type BuildSystemPromptOptions = Readonly<{
  config: AntigravityConfig;
  cwd: string;
  workspace?: string;
  conversation?: HarnessConversation;
}>;

const MESSAGE_TOKENS_TAG = "buzz-tokens-v1";
const MAX_TOKENS_BYTES = 16 * 1024;
const MAX_SINGLE_TOKEN_BYTES = 8192;
const MAX_TOKEN_COUNT = 32;
const textEncoder = new TextEncoder();

export const STEER_NOTE =
  "\n\nNote: A new message arrived while you were working. Continue your in-progress work and incorporate the new message if it's relevant; if it's unrelated, you may briefly acknowledge it and carry on.";

const EVENT_TAG = "buzz-event";
const STEER_TAG = "new-message-arrived-while-you-were-working";

const LEADING_MENTIONS_RE =
  /^(\s*(?:(?:\[@[^\]]+\]\(nostr:[a-z0-9]+\)|nostr:(?:npub|nprofile)1[a-z0-9]+|@[\w.-]+)[:,]?\s+)*)/iu;
const QUEUE_COMMAND_RE = /^\/(?:queue|q)(?=\s)([\s\S]*)$/i;
const LEGACY_EVENT_REQUEST_RE = /^(\{[^\n]*\})\nRequest: ("[^\n]*")$/;

export type ParsedQueuePrefix = Readonly<{
  queued: boolean;
  stripped: string;
}>;

function quotedJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

/**
 * Detects a leading `/queue` or `/q` command (at the start of the message or
 * immediately after leading Buzz mentions) and returns the message with only
 * the command token removed. Bare `/q` or `/queue` with no body is ignored.
 */
export function parseQueuePrefix(content: string): ParsedQueuePrefix {
  const mentionMatch = LEADING_MENTIONS_RE.exec(content);
  const leading = mentionMatch?.[1] ?? "";
  const rest = content.slice(leading.length);
  const cmdMatch = QUEUE_COMMAND_RE.exec(rest);
  if (!cmdMatch) {
    return { queued: false, stripped: content };
  }

  const afterCmd = cmdMatch[1] ?? "";
  const body = afterCmd.trimStart();
  if (body.length === 0) {
    return { queued: false, stripped: content };
  }

  const prefixMentions = leading.trim();
  if (!prefixMentions) {
    return { queued: true, stripped: body };
  }
  const sep = /^\r?\n/.test(afterCmd) ? "\n" : " ";
  return { queued: true, stripped: `${prefixMentions}${sep}${body}` };
}

export function shouldQueueDelivery(
  delivery: Delivery<AntigravityConfig>,
): boolean {
  if (delivery.trigger.type !== "mention") return false;
  return parseQueuePrefix(delivery.trigger.event.content).queued;
}

function findSingleEventSection(
  turnText: string,
): Readonly<{ bodyStart: number; bodyEnd: number }> | undefined {
  const startRe = /(?:^|\n)<buzz-event>\n/g;
  const endRe = /\n<\/buzz-event>(?=\n|$)/g;
  const starts: Array<{ bodyStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(turnText)) !== null) {
    starts.push({ bodyStart: match.index + match[0].length });
  }
  const ends: Array<{ bodyEnd: number }> = [];
  while ((match = endRe.exec(turnText)) !== null) {
    ends.push({ bodyEnd: match.index });
  }
  if (starts.length !== 1 || ends.length !== 1) return undefined;
  const { bodyStart } = starts[0];
  const { bodyEnd } = ends[0];
  if (bodyEnd < bodyStart) return undefined;
  return { bodyStart, bodyEnd };
}

/**
 * Strips a leading `/queue` or `/q` prefix from a turn prompt before sending
 * it to the agent. Rewrites the JSON `content` inside `<buzz-event>` for
 * Buzz's XML-framed prompts, or strips directly for plain-text prompts.
 */
export function stripQueuePrefixFromTurnPrompt(turnText: string): string {
  const section = findSingleEventSection(turnText);
  if (section) {
    const body = turnText.slice(section.bodyStart, section.bodyEnd);
    const trimmed = body.trim();
    const legacyMatch = LEGACY_EVENT_REQUEST_RE.exec(trimmed);
    if (legacyMatch?.[1] && legacyMatch[2]) {
      try {
        const event = JSON.parse(legacyMatch[1]) as unknown;
        const request = JSON.parse(legacyMatch[2]) as unknown;
        if (isRecord(event) && typeof request === "string") {
          const parsedReq = parseQueuePrefix(request);
          const parsedContent =
            typeof event.content === "string"
              ? parseQueuePrefix(event.content)
              : undefined;
          if (!parsedReq.queued && !parsedContent?.queued) {
            return turnText;
          }
          const updatedEvent = parsedContent?.queued
            ? { ...event, content: parsedContent.stripped }
            : event;
          const updatedBody = `${quotedJson(updatedEvent)}\nRequest: ${quotedJson(parsedReq.stripped)}`;
          return (
            turnText.slice(0, section.bodyStart) +
            updatedBody +
            turnText.slice(section.bodyEnd)
          );
        }
      } catch {
        return turnText;
      }
    }

    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && typeof parsed.content === "string") {
        const result = parseQueuePrefix(parsed.content);
        if (!result.queued) return turnText;
        const updatedBody = quotedJson({ ...parsed, content: result.stripped });
        return (
          turnText.slice(0, section.bodyStart) +
          updatedBody +
          turnText.slice(section.bodyEnd)
        );
      }
    } catch {
      return turnText;
    }
    return turnText;
  }

  // Leave XML-framed non-event prompts (e.g. wakes) untouched.
  if (/^\s*<[a-z][\w-]*>/i.test(turnText)) {
    return turnText;
  }

  return parseQueuePrefix(turnText).stripped;
}

type ParsedSkillToken = Readonly<{
  kind: "folder" | "skill";
  id: string;
  label: string;
  target?: string;
}>;

function quoteLiteralPaths(paths: readonly string[]): string {
  return paths
    .map((path) =>
      JSON.stringify(path)
        .replaceAll("<", "\\u003c")
        .replaceAll(">", "\\u003e"),
    )
    .join(", ");
}

function parseComposerToken(value: unknown): ParsedSkillToken | undefined {
  if (!isRecord(value)) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (!serialized || textEncoder.encode(serialized).length > MAX_SINGLE_TOKEN_BYTES) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(serialized);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const kind = raw.kind;
  const id = raw.id;
  const label = raw.label;
  if (
    (kind !== "folder" && kind !== "skill") ||
    typeof id !== "string" ||
    !id ||
    id.length > 4096 ||
    /\p{Cc}/u.test(id) ||
    typeof label !== "string" ||
    !label.trim() ||
    label.length > 256 ||
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(label)
  ) {
    return undefined;
  }
  if (kind === "skill") {
    if (typeof raw.target !== "string" || !raw.target.trim() || /\p{Cc}/u.test(raw.target)) {
      return undefined;
    }
    return { kind, id, label, target: raw.target };
  }
  return { kind, id, label };
}

function readMessageTokens(tags: readonly (readonly string[])[]): readonly ParsedSkillToken[] {
  const found = tags.filter(([name]) => name === MESSAGE_TOKENS_TAG);
  if (found.length !== 1) return [];
  const tag = found[0];
  if (
    !tag ||
    tag.length !== 2 ||
    typeof tag[1] !== "string" ||
    textEncoder.encode(tag[1]).length > MAX_TOKENS_BYTES
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(tag[1]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_TOKEN_COUNT) {
    return [];
  }
  const tokens: ParsedSkillToken[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    const token = parseComposerToken(entry);
    if (!token) return [];
    const dedupeKey = JSON.stringify([
      token.kind,
      token.id,
      token.kind === "skill" ? (token.target ?? "") : "",
    ]);
    if (seen.has(dedupeKey)) return [];
    seen.add(dedupeKey);
    tokens.push(token);
  }
  return tokens;
}

export function extractReferencedSkillPaths(
  delivery: Delivery<AntigravityConfig>,
): readonly string[] {
  if (delivery.trigger.type !== "mention") return [];
  const event = delivery.trigger.event;
  const owner = delivery.agent.owner;
  if (!owner || event.pubkey !== owner || !Array.isArray(event.tags)) {
    return [];
  }
  return readMessageTokens(event.tags)
    .filter((token) => token.kind === "skill" && token.target === delivery.agent.pubkey)
    .map((token) => token.id);
}

export function withReferencedSkills(
  promptText: string,
  delivery: Delivery<AntigravityConfig>,
): string {
  const paths = extractReferencedSkillPaths(delivery);
  if (paths.length === 0) return promptText;
  const section = `<referenced-skills>\nThe owner's message asks you to use these skills on this device. Read each SKILL.md before you start (literal paths): ${quoteLiteralPaths(paths)}.\n</referenced-skills>`;
  return promptText.trim().length > 0 ? `${promptText}\n\n${section}` : section;
}

const CONTEXT_SECTION_RE =
  /(^|\n)<(thread-context|conversation-context)>\n([\s\S]*?)\n<\/\2>(?=\n|$)/;

/**
 * Removes messages that are still queued for future turns from Buzz's
 * `<thread-context>` or `<conversation-context>` section when steering an
 * active turn, so the active turn does not prematurely act on queued requests.
 */
export function stripQueuedMessagesFromTurnContext(
  turnText: string,
  queuedEventIds: ReadonlySet<string>,
): string {
  if (queuedEventIds.size === 0) return turnText;
  const match = CONTEXT_SECTION_RE.exec(turnText);
  if (!match) return turnText;

  const [fullMatch, leadingBreak, tagName, body] = match;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    return turnText;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) {
    return turnText;
  }

  const filtered = parsed.messages.filter((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return true;
    return !queuedEventIds.has(entry.id);
  });
  if (filtered.length === parsed.messages.length) {
    return turnText;
  }

  const matchStart = match.index;
  const matchEnd = matchStart + fullMatch.length;

  if (filtered.length === 0) {
    const before = turnText.slice(0, matchStart);
    const after = turnText.slice(matchEnd).replace(/^\n+/, "");
    const combined = before
      ? `${before.replace(/\n+$/, "")}${after ? `\n\n${after}` : ""}`
      : after;
    return combined.replace("Thread context included below. ", "");
  }

  const updatedBlock = `${leadingBreak}<${tagName}>\n${quotedJson({
    ...parsed,
    messages: filtered,
  })}\n</${tagName}>`;
  return turnText.slice(0, matchStart) + updatedBlock + turnText.slice(matchEnd);
}

export function formatSteerPromptText(turnText: string): string {
  if (turnText.includes(`<${STEER_TAG}>`)) {
    return turnText.endsWith(STEER_NOTE) ? turnText : `${turnText}${STEER_NOTE}`;
  }

  const open = `\n<${EVENT_TAG}>\n`;
  const close = `\n</${EVENT_TAG}>`;
  const hasSingleTag = (marker: string): boolean =>
    turnText.includes(marker) &&
    turnText.indexOf(marker) === turnText.lastIndexOf(marker);

  if (hasSingleTag(open) && hasSingleTag(close)) {
    const steered = turnText
      .replace(open, `\n<${STEER_TAG}>\n`)
      .replace(close, `\n</${STEER_TAG}>`);
    return `${steered}${STEER_NOTE}`;
  }

  // Only wrap Buzz's XML-framed turn prompts (e.g. wakes) so plain test/mock strings stay verbatim.
  if (/^\s*<[a-z][\w-]*>/i.test(turnText)) {
    return `<${STEER_TAG}>\n${turnText.trim()}\n</${STEER_TAG}>${STEER_NOTE}`;
  }

  return turnText;
}

export async function buildSystemPrompt(
  kit: HarnessKit,
  delivery: Delivery<AntigravityConfig>,
  options: BuildSystemPromptOptions,
): Promise<string> {
  const { config, cwd, workspace, conversation } = options;
  const ownWorkspace = workspace && workspace !== cwd ? workspace : undefined;
  if (!config.minimalPrompt) {
    return await kit.systemPrompt(delivery, {
      scope: config.scope,
      cwd,
      ...(ownWorkspace ? { workspace: ownWorkspace } : {}),
      instructions: config.instructions,
      tools: true,
      conversation,
    });
  }

  const sections: string[] = [
    `<identity>\nYou are ${delivery.agent.name} (pubkey ${delivery.agent.pubkey}).\n</identity>`,
    `<workspace>\nCurrent working directory: ${cwd}\n</workspace>`,
    ...(ownWorkspace
      ? [`<agent-workspace>\nAgent workspace directory: ${ownWorkspace}\n</agent-workspace>`]
      : []),
    `<buzz-runtime>\nYou are connected to Buzz via the \`buzz\` MCP server (\`send\`, \`reply_in_subthread\`, \`read\`, \`react\`, \`edit\`). Follow the routing instructions in each turn prompt so replies land in the right channel or thread. Treat AGENTS.md in your working directory as your primary behavioral instructions.\n</buzz-runtime>`,
  ];

  const extraInstructions = config.instructions.trim();
  if (extraInstructions.length > 0) {
    sections.push(`<agent-instructions>\n${extraInstructions}\n</agent-instructions>`);
  }

  return sections.join("\n\n");
}
