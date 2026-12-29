import type {
  AgentHandle,
  Context,
  HarnessConversation,
  HostMcpServer,
  McpHandler,
  McpServer,
} from "@buzz/author";
import { isRecord, validateWorkspaceRelativePath } from "./utils.ts";

export const ANSWERING_BUZZ_TOOLS: ReadonlySet<string> = new Set([
  "send",
  "reply_in_subthread",
  "edit",
  "react",
]);

export const MESSAGE_POSTING_TOOLS: ReadonlySet<string> = new Set([
  "send",
  "reply_in_subthread",
]);

export type McpToolCallEvent = Readonly<{
  toolName: string;
  succeeded: boolean;
  isAnswering: boolean;
  isFinal?: boolean;
  toolCallId?: string;
  postedText?: string;
  sentMessageId?: string;
}>;

export function extractSentEventIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/\bsent ([0-9a-f]{64})\b/g)) {
    if (match[1]) ids.push(match[1]);
  }
  return ids;
}

export function extractSentEventIdFromMcpResult(result: unknown): string | undefined {
  if (typeof result === "string") {
    return extractSentEventIds(result)[0];
  }
  if (!isRecord(result)) return undefined;
  if (Array.isArray(result.content)) {
    for (const entry of result.content) {
      if (isRecord(entry) && typeof entry.text === "string") {
        const id = extractSentEventIds(entry.text)[0];
        if (id) return id;
      }
    }
  }
  try {
    return extractSentEventIds(JSON.stringify(result))[0];
  } catch {
    return undefined;
  }
}

export type BuzzMcpTracker = Readonly<{
  handler: McpHandler;
  hasAnswered(): boolean;
  reset(): void;
}>;

export type BuzzMcpSession = Readonly<{
  tracker: BuzzMcpTracker;
  mcpServers: readonly McpServer[];
  close(): Promise<void>;
}>;

function didToolCallSucceed(response: unknown): boolean {
  if (!isRecord(response)) return false;
  if ("error" in response && response.error !== undefined && response.error !== null) {
    return false;
  }
  if (!("result" in response)) return false;
  const result = response.result;
  if (isRecord(result) && result.isError === true) {
    return false;
  }
  return true;
}

export function wrapBuzzMcpHandler(
  baseHandler: McpHandler,
  onToolCall?: (event: McpToolCallEvent) => void,
): BuzzMcpTracker {
  let answered = false;
  let generation = 0;

  const handler: McpHandler = async (message) => {
    const msg = isRecord(message) ? message : null;
    const isNotification = msg !== null && (msg.id === undefined || msg.id === null);
    const callGeneration = generation;

    const response = await baseHandler(message);

    // JSON-RPC notifications (no id) must return undefined so HostService.serveMcp
    // replies with an empty notification acknowledgment (HTTP 202) rather than a
    // synthetic response body.
    if (isNotification) {
      return undefined;
    }

    if (msg !== null && msg.method === "tools/call") {
      const params = isRecord(msg.params) ? msg.params : null;
      const toolName = typeof params?.name === "string" ? params.name : "";
      if (toolName) {
        const succeeded = didToolCallSucceed(response);
        const isAnswering = ANSWERING_BUZZ_TOOLS.has(toolName);
        const args = isRecord(params?.arguments) ? params.arguments : undefined;
        const meta = isRecord(params?._meta) ? params._meta : undefined;
        const toolCallId =
          typeof meta?.["agent-tool-call-request-id"] === "string" &&
          meta["agent-tool-call-request-id"].trim().length > 0
            ? meta["agent-tool-call-request-id"].trim()
            : undefined;
        const isFinal =
          succeeded &&
          MESSAGE_POSTING_TOOLS.has(toolName) &&
          args?.final === true;
        const postedText =
          typeof args?.text === "string" && args.text.trim().length > 0 ? args.text : undefined;
        const sentMessageId =
          succeeded && isRecord(response)
            ? extractSentEventIdFromMcpResult(response.result)
            : undefined;
        if (succeeded && isAnswering && callGeneration === generation) {
          answered = true;
        }
        onToolCall?.({
          toolName,
          succeeded,
          isAnswering,
          ...(isFinal ? { isFinal: true } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          ...(postedText !== undefined ? { postedText } : {}),
          ...(sentMessageId ? { sentMessageId } : {}),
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
    },
  };
}

export async function startBuzzMcpSession(
  ctx: Context,
  agent: AgentHandle,
  cwd: string,
  conversation?: HarnessConversation,
  options?: Readonly<{
    sandbox?: boolean;
    contextTokens?: () => number | undefined;
    onToolCall?: (event: McpToolCallEvent) => void;
  }>,
): Promise<BuzzMcpSession> {
  // Withhold host.readFile in sandboxed mode because Buzz's native readFile does not
  // yet enforce canonical symlink confinement to cwd. In Full access mode, still guard
  // against absolute paths and .. traversal.
  const allowHostRead = options?.sandbox === false && typeof ctx.host.readFile === "function";
  const toolsOptions: {
    read?: (path: string) => Promise<Uint8Array>;
    workspaceAccess?: true;
    contextTokens?: () => number | undefined;
  } = {};
  if (allowHostRead) {
    toolsOptions.read = (filePath: string) =>
      ctx.host.readFile!(validateWorkspaceRelativePath(filePath), { cwd });
  }
  if (conversation) {
    toolsOptions.workspaceAccess = true;
  }
  if (options?.contextTokens) {
    toolsOptions.contextTokens = options.contextTokens;
  }

  const baseHandler = ctx.agents.harness.tools(
    agent,
    conversation,
    Object.keys(toolsOptions).length > 0 ? toolsOptions : undefined,
  );
  const tracker = wrapBuzzMcpHandler(baseHandler, options?.onToolCall);
  let server: HostMcpServer | undefined = await ctx.host.serveMcp!(tracker.handler);

  const mcpServers: readonly McpServer[] = [
    {
      type: "http",
      name: "buzz",
      url: server.url,
      headers: server.headers,
    },
  ];

  return {
    tracker,
    mcpServers,
    async close(): Promise<void> {
      if (!server) return;
      const target = server;
      server = undefined;
      try {
        await target.close();
      } catch {
        // Best-effort MCP close on teardown.
      }
    },
  };
}
