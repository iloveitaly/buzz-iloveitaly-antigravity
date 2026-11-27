import type { Host } from "@buzz/author";
import { isValidWorkspace } from "./config.ts";

export type WorkspaceAgentsMdStatus =
  | Readonly<{
      status: "found";
      resolvedDir: string;
      bytes: number;
      firstLine: string;
      preview: string;
    }>
  | Readonly<{
      status: "missing";
      resolvedDir: string;
    }>
  | Readonly<{ status: "directory-missing" }>
  | Readonly<{ status: "invalid" }>
  | Readonly<{ status: "unavailable" }>;

const MAX_FIRST_LINE_CHARS = 80;
const MAX_PREVIEW_CHARS = 500;

function extractFirstLine(text: string): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const cleaned = trimmed.replace(/^#+\s*/, "").trim();
    if (!cleaned) continue;
    if (cleaned.length <= MAX_FIRST_LINE_CHARS) {
      return cleaned;
    }
    return `${cleaned.slice(0, MAX_FIRST_LINE_CHARS - 1)}…`;
  }
  return "(empty file)";
}

function buildPreview(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_PREVIEW_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

export async function inspectWorkspaceAgentsMd(
  host: Host | undefined,
  workspace: string,
): Promise<WorkspaceAgentsMdStatus> {
  if (!isValidWorkspace(workspace)) {
    return { status: "invalid" };
  }
  if (
    typeof host?.resolveDirectory !== "function" ||
    typeof host?.readFile !== "function"
  ) {
    return { status: "unavailable" };
  }

  const trimmed = workspace.trim();
  let resolvedDir: string;
  try {
    resolvedDir = await host.resolveDirectory(trimmed, { create: false });
  } catch {
    return { status: "directory-missing" };
  }

  let bytes: Uint8Array;
  try {
    bytes = await host.readFile("AGENTS.md", { cwd: resolvedDir });
  } catch {
    return { status: "missing", resolvedDir };
  }

  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return {
    status: "found",
    resolvedDir,
    bytes: bytes.byteLength,
    firstLine: extractFirstLine(decoded),
    preview: buildPreview(decoded),
  };
}
