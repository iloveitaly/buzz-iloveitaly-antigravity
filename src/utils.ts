import type { Context, Host } from "@buzz/author";

export const DISPOSED_RUNTIME_ERROR =
  "Antigravity Buzz plugin runtime has been disposed.";

export const DESKTOP_HOST_UNAVAILABLE =
  "Antigravity requires Buzz Desktop with local process and MCP host support.";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isDesktopHost(
  ctx: Context,
  options?: Readonly<{ requireRunCommand?: boolean }>,
): boolean {
  const hasCore =
    typeof ctx.host?.spawn === "function" &&
    typeof ctx.host?.serveMcp === "function";
  if (!hasCore) return false;
  return options?.requireRunCommand
    ? typeof ctx.host?.runCommand === "function"
    : true;
}

export async function resolveWorkspaceDir(
  host: Host | undefined,
  workspace: string,
  options: Readonly<{ create?: boolean; fallbackOnError?: boolean }> = { create: true },
): Promise<string> {
  if (typeof host?.resolveDirectory !== "function") {
    return workspace;
  }
  const create = options.create ?? true;
  if (options.fallbackOnError) {
    try {
      return await host.resolveDirectory(workspace, { create });
    } catch {
      return workspace;
    }
  }
  return await host.resolveDirectory(workspace, { create });
}

export function slotKeyFor(agentKey: string, conversationKey: string): string {
  return `${agentKey}\0${conversationKey}`;
}

export function validateWorkspaceRelativePath(filePath: string): string {
  if (typeof filePath !== "string") {
    throw new Error("Workspace file path must be a relative path string.");
  }
  const trimmed = filePath.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("Workspace file path is empty or contains invalid characters.");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error("Workspace file path must be relative to the agent workspace.");
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) {
    throw new Error("Workspace file path must stay within the agent workspace.");
  }
  return segments.join("/");
}

export function isDesktopUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /desktop only|requires.*desktop|not available in browser|tauri.*unavailable|host.*unavailable/i.test(
    message,
  );
}
