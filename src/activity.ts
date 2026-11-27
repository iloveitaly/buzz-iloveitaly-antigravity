import { isRecord, nonEmptyString } from "./utils.ts";

const MAX_TARGET_LENGTH = 60;

export type TurnActivityCallbacks = Readonly<{
  onStep?: (tool: string, target?: string) => void;
  onNamed?: (title: string) => void;
}>;

export type TurnActivityTracker = Readonly<{
  handleUpdate(update: Record<string, unknown>): void;
  getAssistantText(): string;
  resetAssistantText(): void;
  getTitle(): string | undefined;
}>;

function truncateTarget(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_TARGET_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_TARGET_LENGTH - 1)}…`;
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return base || normalized;
}

export function normalizeToolName(update: Record<string, unknown>): string {
  let raw =
    nonEmptyString(update.name) ??
    nonEmptyString(update.title) ??
    nonEmptyString(update.kind) ??
    "tool";

  raw = raw.replace(/^run\s+/i, "").trim();

  // Strip MCP prefixes: mcp__server__tool, mcp_buzz_tool, mcp_<server>_<tool>
  const doublePrefix = /^mcp__[^_]+__(.+)$/i.exec(raw);
  if (doublePrefix) return doublePrefix[1];

  const buzzPrefix = /^mcp_buzz_(.+)$/i.exec(raw);
  if (buzzPrefix) return buzzPrefix[1];

  const singlePrefix = /^mcp_[^_]+_(.+)$/i.exec(raw);
  if (singlePrefix) return singlePrefix[1];

  return raw;
}

export function extractToolTarget(update: Record<string, unknown>): string | undefined {
  const input = isRecord(update.rawInput)
    ? update.rawInput
    : isRecord(update.args)
      ? update.args
      : undefined;

  if (input) {
    for (const key of ["file_path", "filePath", "path", "target_file", "filename"]) {
      const p = nonEmptyString(input[key]);
      if (p) return truncateTarget(basenameOf(p));
    }

    for (const key of ["command", "cmd", "CommandLine"]) {
      const cmd = nonEmptyString(input[key]);
      if (cmd) return truncateTarget(cmd);
    }

    for (const key of ["pattern", "query", "url", "glob"]) {
      const val = nonEmptyString(input[key]);
      if (val) return truncateTarget(val);
    }

    for (const key of ["toolSummary", "description"]) {
      const summary = nonEmptyString(input[key]);
      if (summary) return truncateTarget(summary);
    }
  }

  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      if (isRecord(loc)) {
        const p = nonEmptyString(loc.path);
        if (p) return truncateTarget(basenameOf(p));
      }
    }
  }

  return undefined;
}

export function createTurnActivityTracker(
  callbacks: TurnActivityCallbacks,
): TurnActivityTracker {
  let assistantText = "";
  let lastStepKey: string | undefined;
  let emittedTitle: string | undefined;

  function emitStep(tool: string, target?: string): void {
    const cleanTarget = target && target.length > 0 ? target : undefined;
    const key = `${tool}\0${cleanTarget ?? ""}`;
    if (key === lastStepKey) return;
    lastStepKey = key;
    callbacks.onStep?.(tool, cleanTarget);
  }

  function handleUpdate(update: Record<string, unknown>): void {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    switch (kind) {
      case "agent_thought_chunk": {
        emitStep("thinking");
        break;
      }

      case "agent_message_chunk": {
        const content = isRecord(update.content) ? update.content : undefined;
        if (content && content.type === "text" && typeof content.text === "string") {
          assistantText += content.text;
          if (content.text.length > 0) {
            emitStep("writing reply");
          }
        }
        break;
      }

      case "tool_call":
      case "tool_call_update": {
        const status = typeof update.status === "string" ? update.status : "";
        if (status === "completed" || status === "failed" || status === "cancelled") {
          break;
        }
        const tool = normalizeToolName(update);
        const target = extractToolTarget(update);
        emitStep(tool, target);
        break;
      }

      case "session_info_update": {
        const title = nonEmptyString(update.title);
        if (title && emittedTitle === undefined) {
          emittedTitle = title;
          callbacks.onNamed?.(title);
        }
        break;
      }

      default:
        break;
    }
  }

  return {
    handleUpdate,
    getAssistantText: () => assistantText,
    resetAssistantText: () => {
      assistantText = "";
    },
    getTitle: () => emittedTitle,
  };
}
