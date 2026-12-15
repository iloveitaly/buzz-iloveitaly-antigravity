import type {
  Agent,
  CompletionQuery,
  CompletionResult,
  ComposerCompletionProps,
  ComposerSession,
  ComposerToolProps,
  Context,
  Host,
} from "@buzz/author";
import { normalizeConfig, isValidWorkspace } from "./config.ts";

export const ANTIGRAVITY_AGENT_TYPE = "com.iloveitaly.antigravity/antigravity";
export const SOPS_CACHE_TTL_MS = 10_000;
const LIST_SOPS_TIMEOUT_MS = 5_000;
const MAX_SOP_FILES = 200;
const MAX_READ_SUMMARIES = 50;
const MAX_SUMMARY_CHARS = 90;

export type SopFileEntry = Readonly<{
  relativePath: string;
  summary?: string;
}>;

export type WorkspaceSopsListing = Readonly<{
  exists: boolean;
  items: readonly SopFileEntry[];
}>;

export type TargetAgentResolution =
  | Readonly<{ status: "resolved"; agent: Agent }>
  | Readonly<{ status: "ambiguous" }>
  | Readonly<{ status: "none" }>;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateSummary(text: string, max = MAX_SUMMARY_CHARS): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1)}…`;
}

/**
 * Matches `sops/` after the start of text or a whitespace / opening delimiter,
 * rejecting URL path segments or mid-word substrings.
 */
export function sopsQuery(text: string, caret: number): CompletionQuery | null {
  if (!Number.isInteger(caret) || caret < 0 || caret > text.length) {
    return null;
  }
  const before = text.slice(Math.max(0, caret - 160), caret);
  const match = before.match(/(?:^|[\s([{])sops\/([^\s)\]}]*)$/u);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caret - query.length - 5;
  if (start < 0) return null;
  if (start > 0 && !/[\s([{]/u.test(text[start - 1] ?? "")) {
    return null;
  }
  return { start, end: caret, query };
}

/**
 * Normalizes `find` stdout into sorted, deduplicated relative `.md` paths.
 */
export function parseSopFileList(stdout: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    let cleaned = rawLine.trim().replace(/\\/g, "/");
    while (cleaned.startsWith("./")) {
      cleaned = cleaned.slice(2);
    }
    if (!cleaned || cleaned.startsWith("/")) continue;
    const segments = cleaned.split("/").filter((s) => s.length > 0 && s !== ".");
    if (segments.length === 0 || segments.some((s) => s === "..")) continue;
    const normalized = segments.join("/");
    if (!/\.md$/i.test(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }

  paths.sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b),
  );
  return paths.slice(0, MAX_SOP_FILES);
}

/**
 * Extracts a short subtitle for an SOP Markdown file from frontmatter `description:`
 * or the first non-empty heading/body line.
 */
export function extractMarkdownSummary(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  let bodyStart = 0;

  if (lines[0]?.trim() === "---") {
    let closingIndex = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === "---") {
        closingIndex = i;
        break;
      }
      const descMatch = /^\s*description\s*:\s*(.+?)\s*$/i.exec(lines[i] ?? "");
      if (descMatch) {
        const unquoted = descMatch[1].replace(/^(['"])(.*)\1$/, "$2").trim();
        if (unquoted.length > 0) {
          return truncateSummary(unquoted);
        }
      }
    }
    if (closingIndex !== -1) {
      bodyStart = closingIndex + 1;
    }
  }

  for (let i = bodyStart; i < lines.length; i++) {
    const raw = (lines[i] ?? "").trim();
    if (!raw) continue;
    const stripped = raw.replace(/^#+\s*/, "").replace(/\s*#+\s*$/, "").trim();
    if (stripped.length > 0) {
      return truncateSummary(stripped);
    }
  }

  return undefined;
}

function buildSopsDirPath(workspace: string): string {
  const trimmed = workspace.trim().replace(/\/+$/, "");
  return trimmed ? `${trimmed}/sops` : "sops";
}

const MAX_SOP_DEPTH = 4;

/**
 * Normalizes `host.listFiles` results relative to `resolvedSopsDir` into sorted,
 * deduplicated `.md` paths bounded to `MAX_SOP_DEPTH`.
 */
export function normalizeListedSopPaths(
  resolvedSopsDir: string,
  listed: readonly Readonly<{ path: string }>[],
): string[] {
  const base = resolvedSopsDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const prefix = base ? `${base}/` : "";
  const relativeLines: string[] = [];

  for (const entry of listed) {
    const full = entry.path.replace(/\\/g, "/");
    let rel: string;
    if (prefix && full.startsWith(prefix)) {
      rel = full.slice(prefix.length);
    } else if (!full.startsWith("/")) {
      rel = full;
    } else {
      continue;
    }
    const segments = rel.split("/").filter((s) => s.length > 0 && s !== ".");
    if (segments.length === 0 || segments.length > MAX_SOP_DEPTH) continue;
    relativeLines.push(segments.join("/"));
  }

  return parseSopFileList(relativeLines.join("\n"));
}

export async function listWorkspaceSops(
  host: Host | undefined,
  workspace: string,
  options?: Readonly<{ readSummaries?: boolean }>,
): Promise<WorkspaceSopsListing> {
  if (!isValidWorkspace(workspace)) {
    return { exists: false, items: [] };
  }
  const hasListFiles = typeof host?.listFiles === "function";
  const hasSpawn = typeof host?.spawn === "function";
  if (typeof host?.resolveDirectory !== "function" || (!hasListFiles && !hasSpawn)) {
    return { exists: false, items: [] };
  }

  let resolvedSopsDir: string;
  try {
    resolvedSopsDir = await host.resolveDirectory(buildSopsDirPath(workspace), {
      create: false,
    });
  } catch {
    return { exists: false, items: [] };
  }

  let paths: string[] = [];

  if (hasListFiles) {
    try {
      const listed = await host.listFiles!(resolvedSopsDir, { suffix: ".md" });
      paths = normalizeListedSopPaths(resolvedSopsDir, listed);
    } catch {
      paths = [];
    }
  }

  // Fall back to `find -L` when host.listFiles is unavailable, fails, or finds
  // nothing (preserving symlinked sops/ entries).
  if (paths.length === 0 && hasSpawn) {
    let stdout = "";
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const proc = await host.spawn!("list-sops", {
        cwd: resolvedSopsDir,
        onStdout: (chunk) => {
          stdout += chunk;
        },
        onStderr: () => {},
      });
      const killPromise = new Promise<null>((resolve) => {
        timeout = setTimeout(() => {
          void proc.kill();
          resolve(null);
        }, LIST_SOPS_TIMEOUT_MS);
      });
      await Promise.race([proc.exited, killPromise]);
      paths = parseSopFileList(stdout);
    } catch {
      return { exists: true, items: [] };
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  }

  if (paths.length === 0) {
    return { exists: true, items: [] };
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const canRead = options?.readSummaries !== false && typeof host.readFile === "function";
  const entries = await Promise.all(
    paths.map(async (relativePath, index): Promise<SopFileEntry> => {
      if (!canRead || index >= MAX_READ_SUMMARIES) {
        return { relativePath };
      }
      try {
        const bytes = await host.readFile!(relativePath, { cwd: resolvedSopsDir });
        const summary = extractMarkdownSummary(decoder.decode(bytes));
        return summary ? { relativePath, summary } : { relativePath };
      } catch {
        return { relativePath };
      }
    }),
  );

  return { exists: true, items: entries };
}

function selectAntigravityAgents(
  agents: readonly Agent[],
  sessionScope: string | undefined,
): readonly Agent[] {
  const matchingType = agents.filter(
    (agent) => agent.type === ANTIGRAVITY_AGENT_TYPE,
  );
  if (!sessionScope || matchingType.length === 0) {
    return matchingType;
  }
  const scoped = matchingType.filter((agent) => agent.relay === sessionScope);
  return scoped.length > 0 ? scoped : matchingType;
}

/**
 * Resolves the single addressed Antigravity agent without merging across agents.
 */
export function resolveTargetAntigravityAgent(params: Readonly<{
  agents: readonly Agent[];
  composerRecipients?: readonly string[];
  observationText: string;
  session: ComposerSession;
  channelId: string;
}>): TargetAgentResolution {
  const candidates = selectAntigravityAgents(
    params.agents,
    params.session?.scope,
  );
  if (candidates.length === 0) {
    return { status: "none" };
  }

  if (params.composerRecipients && params.composerRecipients.length > 0) {
    const recipientSet = new Set(params.composerRecipients);
    const matched = candidates.filter((agent) => recipientSet.has(agent.pubkey));
    if (matched.length === 1) {
      return { status: "resolved", agent: matched[0] };
    }
    if (matched.length > 1) {
      return { status: "ambiguous" };
    }
    return { status: "none" };
  }

  const sortedByName = candidates
    .filter((agent) => agent.name.trim().length > 0)
    .slice()
    .sort((a, b) => b.name.length - a.name.length);
  const inlineMatches: Agent[] = [];
  for (const agent of sortedByName) {
    const pattern = new RegExp(
      `(?:^|[\\s([{])@${escapeRegExp(agent.name.trim())}(?=$|[\\s.,!?;:)\\]}])`,
      "i",
    );
    if (pattern.test(params.observationText)) {
      inlineMatches.push(agent);
    }
  }
  if (inlineMatches.length === 1) {
    return { status: "resolved", agent: inlineMatches[0] };
  }
  if (inlineMatches.length > 1) {
    return { status: "ambiguous" };
  }

  const channel = params.session?.channels?.get?.(params.channelId);
  if (channel && (channel.channelType === "dm" || channel.channelType === "solo")) {
    const roster = new Set(channel.participants ?? channel.members ?? []);
    if (roster.size > 0) {
      const matched = candidates.filter((agent) => roster.has(agent.pubkey));
      if (matched.length === 1) {
        return { status: "resolved", agent: matched[0] };
      }
      if (matched.length > 1) {
        return { status: "ambiguous" };
      }
    }
  }

  return { status: "none" };
}

function composerKeyFor(
  scope: string,
  channelId: string,
  threadRootId?: string,
): string {
  return `${scope}\0${channelId}\0${threadRootId ?? ""}`;
}

export type SopsCompletionRuntime = Readonly<{
  dispose(): void;
}>;

export function registerSopsCompletion(ctx: Context): SopsCompletionRuntime {
  const conversation = ctx.conversation;
  if (!conversation || typeof conversation.registerCompletion !== "function") {
    return { dispose() {} };
  }

  const React = ctx.react;
  let disposed = false;

  const composerRecipientsMap = new Map<string, readonly string[]>();
  const recipientListeners = new Set<() => void>();

  type CacheEntry = {
    listing?: WorkspaceSopsListing;
    fetchedAt?: number;
    inFlight?: Promise<WorkspaceSopsListing>;
  };
  const listingCache = new Map<string, CacheEntry>();

  function notifyRecipients(): void {
    for (const listener of Array.from(recipientListeners)) {
      try {
        listener();
      } catch {
        // Keep notifying remaining listeners.
      }
    }
  }

  function subscribeRecipients(listener: () => void): () => void {
    recipientListeners.add(listener);
    return () => {
      recipientListeners.delete(listener);
    };
  }

  function cacheKeyFor(workspace: string, readSummaries: boolean): string {
    return `${buildSopsDirPath(workspace)}:${readSummaries ? "summaries" : "paths-only"}`;
  }

  function getCachedListing(
    workspace: string,
    readSummaries = true,
  ): WorkspaceSopsListing | undefined {
    const key = cacheKeyFor(workspace, readSummaries);
    const entry = listingCache.get(key);
    if (
      entry?.listing &&
      entry.fetchedAt !== undefined &&
      Date.now() - entry.fetchedAt < SOPS_CACHE_TTL_MS
    ) {
      return entry.listing;
    }
    return undefined;
  }

  function ensureListing(
    workspace: string,
    readSummaries: boolean,
    onLoaded: () => void,
  ): WorkspaceSopsListing | undefined {
    const cached = getCachedListing(workspace, readSummaries);
    if (cached) return cached;

    const key = cacheKeyFor(workspace, readSummaries);
    let entry = listingCache.get(key);
    if (!entry) {
      entry = {};
      listingCache.set(key, entry);
    }

    if (!entry.inFlight) {
      const targetEntry = entry;
      targetEntry.inFlight = listWorkspaceSops(ctx.host, workspace, { readSummaries }).then(
        (listing) => {
          targetEntry.listing = listing;
          targetEntry.fetchedAt = Date.now();
          targetEntry.inFlight = undefined;
          if (!disposed) {
            onLoaded();
          }
          return listing;
        },
        () => {
          targetEntry.inFlight = undefined;
          const empty: WorkspaceSopsListing = { exists: false, items: [] };
          targetEntry.listing = empty;
          targetEntry.fetchedAt = Date.now();
          return empty;
        },
      );
    }

    return undefined;
  }

  function AntigravitySopContextTool(props: ComposerToolProps) {
    const key = composerKeyFor(props.scope, props.channelId, props.threadRootId);
    const list = props.audience ? props.audience.recipients : props.recipients;
    const pubkeys = (list ?? []).map((r) => r.pubkey);
    const serialized = pubkeys.join(",");

    React.useEffect(() => {
      composerRecipientsMap.set(key, pubkeys);
      notifyRecipients();
      return () => {
        composerRecipientsMap.delete(key);
        notifyRecipients();
      };
    }, [key, serialized]);

    return null;
  }

  if (typeof conversation.registerTool === "function") {
    conversation.registerTool({
      id: "antigravity-sops-context",
      title: "Antigravity SOP context",
      component: AntigravitySopContextTool,
    });
  }

  function SopCompletion(props: ComposerCompletionProps) {
    const { session, scope, channelId, threadRootId, observation, query, publish } =
      props;
    const [, setVersion] = React.useState(0);

    React.useEffect(() => {
      const bump = () => setVersion((n) => n + 1);
      const unsubAgents = ctx.agents.subscribe(bump);
      const unsubRecipients = subscribeRecipients(bump);
      return () => {
        unsubAgents();
        unsubRecipients();
      };
    }, []);

    const key = composerKeyFor(scope, channelId, threadRootId);
    const composerRecipients = composerRecipientsMap.get(key);
    const target = resolveTargetAntigravityAgent({
      agents: ctx.agents.snapshot().agents,
      composerRecipients,
      observationText: observation.text,
      session,
      channelId,
    });

    const resolvedAgent = target.status === "resolved" ? target.agent : undefined;
    const isProtected = Boolean(resolvedAgent?.protection);
    const agentConfig = resolvedAgent
      ? normalizeConfig(resolvedAgent.config as Record<string, unknown> | undefined)
      : undefined;
    const workspace = agentConfig?.workspace ?? "";
    const readSummaries = !agentConfig?.sandbox;
    const cachedListing =
      target.status === "resolved" && resolvedAgent && !isProtected
        ? getCachedListing(workspace, readSummaries)
        : undefined;

    React.useEffect(() => {
      if (disposed) return undefined;

      let result: CompletionResult | undefined;
      if (target.status === "ambiguous") {
        result = {
          items: [],
          status: "Mention one Antigravity agent to browse SOPs.",
        };
      } else if (target.status === "resolved" && resolvedAgent && !isProtected) {
        const listing =
          cachedListing ??
          ensureListing(workspace, readSummaries, () => {
            setVersion((n) => n + 1);
          });
        if (listing && listing.exists && listing.items.length > 0) {
          const needle = query.query.trim().toLowerCase();
          const filtered = listing.items
            .filter((item) => {
              if (!needle) return true;
              const rel = item.relativePath.toLowerCase();
              const prefixed = `sops/${rel}`;
              const summary = (item.summary ?? "").toLowerCase();
              return (
                rel.includes(needle) ||
                prefixed.includes(needle) ||
                summary.includes(needle)
              );
            })
            .slice(0, 50);

          if (filtered.length > 0) {
            result = {
              items: filtered.map((item) => ({
                id: `sop:${resolvedAgent.key}:${item.relativePath}`,
                label: `sops/${item.relativePath}`,
                ...(item.summary ? { detail: item.summary } : {}),
                edit: { text: `sops/${item.relativePath}` },
              })),
            };
          }
        }
      }

      if (!result) return undefined;
      const withdraw = publish(result);
      return () => {
        if (typeof withdraw === "function") {
          withdraw();
        }
      };
    }, [
      target.status,
      resolvedAgent?.key,
      isProtected,
      workspace,
      readSummaries,
      cachedListing,
      query.query,
      query.start,
      query.end,
      publish,
    ]);

    return null;
  }

  conversation.registerCompletion({
    id: "antigravity-sops",
    title: "SOPs",
    endKeys: [],
    style: "mention",
    match: ({ text, start, end }) => (start === end ? sopsQuery(text, start) : null),
    component: SopCompletion,
  });

  return {
    dispose() {
      disposed = true;
      composerRecipientsMap.clear();
      recipientListeners.clear();
      listingCache.clear();
    },
  };
}
