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

export type McpToolCallEvent = Readonly<{
  toolName: string;
  succeeded: boolean;
  isAnswering: boolean;
}>;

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
        if (succeeded && isAnswering && callGeneration === generation) {
          answered = true;
        }
        onToolCall?.({ toolName, succeeded, isAnswering });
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
  options?: Readonly<{ sandbox?: boolean }>,
): Promise<BuzzMcpSession> {
  // Withhold host.readFile in sandboxed mode because Buzz's native readFile does not
  // yet enforce canonical symlink confinement to cwd. In Full access mode, still guard
  // against absolute paths and .. traversal.
  const allowHostRead = options?.sandbox === false && typeof ctx.host.readFile === "function";
  const readOption = allowHostRead
    ? {
        read: (filePath: string) =>
          ctx.host.readFile!(validateWorkspaceRelativePath(filePath), { cwd }),
      }
    : undefined;

  const baseHandler = ctx.agents.harness.tools(agent, conversation, readOption);
  const tracker = wrapBuzzMcpHandler(baseHandler);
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
