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
