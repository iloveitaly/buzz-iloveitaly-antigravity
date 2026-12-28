import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import {
  parseQueuePrefix,
  stripQueuePrefixFromTurnPrompt,
} from "../src/prompt.ts";
import { FakeRpcError } from "./helpers/fake-acp-peer.ts";
import {
  createFakeAgent,
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

type StoredBinding = {
  sessionId: string;
  workspace: string;
  cursor: string;
  updatedAt: number;
  channelId?: string;
  root?: string;
  model?: string;
  effort?: string;
};

const STORAGE_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";

function readBindings(
  storageData: Map<string, string>,
  agentKey: string,
): Record<string, StoredBinding> {
  const raw = storageData.get(`${STORAGE_PREFIX}${agentKey}`);
  assert.ok(raw, `expected persisted bindings for ${agentKey}`);
  return JSON.parse(raw) as Record<string, StoredBinding>;
}

describe("Persistent Conversation Bindings, Resume & Mid-Turn Steering", () => {
  it("persists Conversation Bindings per agent for thread and channel scopes, skips persistence on pre-handoff failure, and enforces a 200-entry LRU cap", async () => {
    const plugin = await loadPlugin();
    let failSessionNew = false;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/new": (_params, _req, peer) => {
            if (failSessionNew) {
              throw new FakeRpcError(-32603, "Transient startup failure");
            }
            const id = `sess-${peer.requests.filter((r) => r.method === "session/new").length}`;
            return {
              sessionId: id,
              configOptions: [
                {
                  id: "mode",
                  currentValue: "auto",
                  options: [{ value: "auto", name: "Auto" }],
                },
              ],
            };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const threadTurn = createFakeDelivery<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          workspace: "~/repo",
          scope: "thread",
        },
        { channelId: "chan-alpha", rootId: "root-1", eventId: "evt-1", content: "Thread hello" },
      );
      await agentType.run!(threadTurn.delivery);
      assert.deepEqual(await threadTurn.workingPromises[0], { ok: true });

      let saved = readBindings(harness.storageData, "agent-1");
      assert.ok(saved["chan-alpha/root-1"], "thread binding must be keyed by channel/root");
      assert.equal(saved["chan-alpha/root-1"].sessionId, "sess-1");
      assert.equal(saved["chan-alpha/root-1"].workspace, "/Users/alice/repo");
      assert.equal(saved["chan-alpha/root-1"].cursor, "cursor-1");
      assert.equal(typeof saved["chan-alpha/root-1"].updatedAt, "number");

      const channelTurn = createFakeDelivery<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          workspace: "~/repo",
          scope: "channel",
        },
        { channelId: "chan-beta", rootId: "root-ignored", eventId: "evt-2", content: "Channel hello" },
      );
      await agentType.run!(channelTurn.delivery);
      assert.deepEqual(await channelTurn.workingPromises[0], { ok: true });

      saved = readBindings(harness.storageData, "agent-1");
      assert.ok(saved["chan-beta"], "channel binding must be keyed by channelId");
      assert.equal(saved["chan-beta"].sessionId, "sess-2");
      assert.equal(saved["chan-beta"].cursor, "cursor-2");

      failSessionNew = true;
      const failedTurn = createFakeDelivery<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          workspace: "~/repo",
          scope: "thread",
        },
        { channelId: "chan-fail", rootId: "root-fail", eventId: "evt-fail", content: "Will fail" },
      );
      await assert.rejects(() => Promise.resolve(agentType.run!(failedTurn.delivery)), /Transient startup failure/);
      assert.equal(harness.restoredPrompts.length, 1);

      saved = readBindings(harness.storageData, "agent-1");
      assert.equal(saved["chan-fail/root-fail"], undefined, "pre-handoff failure must not persist a binding");
      failSessionNew = false;

      const lruAgent = createFakeAgentHandle({ key: "agent-lru" });
      const seedBindings: Record<string, StoredBinding> = {};
      for (let i = 1; i <= 199; i++) {
        seedBindings[`chan-lru/r-${i}`] = {
          sessionId: `seed-sess-${i}`,
          workspace: "/Users/alice/repo",
          cursor: `seed-cursor-${i}`,
          updatedAt: 1_000 + i,
        };
      }
      harness.storageData.set(`${STORAGE_PREFIX}agent-lru`, JSON.stringify(seedBindings));

      const d200 = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/repo", scope: "thread" },
        { agent: lruAgent, channelId: "chan-lru", rootId: "r-200", eventId: "e-200", content: "msg 200" },
      );
      await agentType.run!(d200.delivery);
      assert.deepEqual(await d200.workingPromises[0], { ok: true });

      const touchR1 = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/repo", scope: "thread" },
        { agent: lruAgent, channelId: "chan-lru", rootId: "r-1", eventId: "e-r1-refresh", content: "refresh r1" },
      );
      await agentType.run!(touchR1.delivery);
      assert.deepEqual(await touchR1.workingPromises[0], { ok: true });

      for (const n of [201, 202]) {
        const dn = createFakeDelivery<AntigravityConfig>(
          { ...agentType.defaults().config, workspace: "~/repo", scope: "thread" },
          { agent: lruAgent, channelId: "chan-lru", rootId: `r-${n}`, eventId: `e-${n}`, content: `msg ${n}` },
        );
        await agentType.run!(dn.delivery);
        assert.deepEqual(await dn.workingPromises[0], { ok: true });
      }

      const lruSaved = readBindings(harness.storageData, "agent-lru");
      const keys = Object.keys(lruSaved);
      assert.equal(keys.length, 200, "bindings per agent must be capped at 200 entries");
      assert.ok(lruSaved["chan-lru/r-1"], "recently used r-1 must not be evicted");
      assert.equal(lruSaved["chan-lru/r-2"], undefined, "LRU entry r-2 must be evicted");
      assert.equal(lruSaved["chan-lru/r-3"], undefined, "LRU entry r-3 must be evicted");
      assert.ok(lruSaved["chan-lru/r-4"], "r-4 must remain");
      assert.ok(lruSaved["chan-lru/r-201"], "new entry r-201 must remain");
      assert.ok(lruSaved["chan-lru/r-202"], "new entry r-202 must remain");
    } finally {
      await harness.dispose();
    }
  });

  it("resumes saved Conversation Bindings via session/resume with saved cursor and fresh system prompt, falling back to session/load with replay suppression when session/resume is unsupported", async () => {
    const plugin = await loadPlugin();

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const t1 = createFakeDelivery<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          workspace: "~/work",
          instructions: "ALPHA_RULE",
          scope: "thread",
        },
        { channelId: "chan-1", rootId: "thread-9", eventId: "e1", content: "First message" },
      );
      await agentType.run!(t1.delivery);
      assert.deepEqual(await t1.workingPromises[0], { ok: true });

      const t2 = createFakeDelivery<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          workspace: "~/work",
          instructions: "BETA_RULE",
          scope: "thread",
        },
        { channelId: "chan-1", rootId: "thread-9", eventId: "e2", content: "Follow-up message" },
      );
      await agentType.run!(t2.delivery);
      assert.deepEqual(await t2.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      const resumeReqs = peer.requests.filter((r) => r.method === "session/resume");
      const newReqs = peer.requests.filter((r) => r.method === "session/new");
      const loadReqs = peer.requests.filter((r) => r.method === "session/load");

      assert.equal(newReqs.length, 1, "only Turn 1 should call session/new");
      assert.equal(resumeReqs.length, 1, "Turn 2 must reopen via session/resume");
      assert.equal(loadReqs.length, 0, "session/load must not be called when session/resume succeeds");

      assert.equal(resumeReqs[0].params?.sessionId, "fake-session-1");
      assert.equal(resumeReqs[0].params?.cwd, "/Users/alice/work");
      const resumeMcp = resumeReqs[0].params?.mcpServers as Array<Record<string, unknown>>;
      assert.equal(resumeMcp.length, 1);
      assert.equal(resumeMcp[0].url, harness.mcpServers[1].url, "session/resume must attach fresh per-turn MCP server");
      const resumeMeta = resumeReqs[0].params?._meta as {
        antigravity?: { systemPrompt?: { append?: string } };
      };
      assert.match(
        resumeMeta?.antigravity?.systemPrompt?.append ?? "",
        /BETA_RULE/,
        "session/resume must carry freshly built system prompt",
      );

      const promptReqs = peer.requests.filter((r) => r.method === "session/prompt");
      assert.equal(promptReqs.length, 2);
      const secondPromptBlocks = promptReqs[1].params?.prompt as Array<{ text: string }>;
      assert.equal(
        secondPromptBlocks[0].text,
        "[since cursor-1] Follow-up message",
        "Turn 2 must pass saved cursor to kit.turnPrompt",
      );

      const saved = readBindings(harness.storageData, "agent-1");
      assert.equal(saved["chan-1/thread-9"].sessionId, "fake-session-1");
      assert.equal(saved["chan-1/thread-9"].cursor, "cursor-2");
    } finally {
      await harness.dispose();
    }

    for (const mode of ["missing-capability", "method-not-found"] as const) {
      const loadHarness = createFakeBuzzContext({
        homeDir: "/Users/alice",
        initialStorage: {
          [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
            "chan-2/root-2": {
              sessionId: "existing-sess-42",
              workspace: "/Users/alice/work",
              cursor: "saved-cursor-41",
              updatedAt: 5_000,
            },
          }),
        },
        onSpawn: () => ({
          knownSessions: ["existing-sess-42"],
          autoInitializeCapabilities:
            mode === "missing-capability"
              ? {
                  loadSession: true,
                  sessionCapabilities: { close: {}, load: {} },
                }
              : undefined,
          handlers: {
            ...(mode === "method-not-found"
              ? {
                  "session/resume": () => {
                    throw new FakeRpcError(-32601, "Method not found: session/resume");
                  },
                }
              : {}),
            "session/load": (params, _req, peer) => {
              const sid = String(params.sessionId);
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Old thought" },
              });
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "tool_call",
                name: "read_file",
                status: "in_progress",
                rawInput: { file_path: "/old/file.ts" },
              });
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "session_info_update",
                title: "Stale Historical Title",
              });
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "HISTORICAL REPLAY TEXT " },
              });
              return {
                sessionId: sid,
                configOptions: [
                  {
                    id: "mode",
                    currentValue: "auto",
                    options: [{ value: "auto", name: "Auto" }],
                  },
                ],
              };
            },
            "session/prompt": (params, _req, peer) => {
              const sid = String(params.sessionId);
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "session_info_update",
                title: "Fresh Turn Title",
              });
              peer.emitSessionUpdate(sid, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Fresh answer" },
              });
              return { stopReason: "end_turn" };
            },
          },
        }),
      });

      try {
        await plugin.apply(loadHarness.ctx);
        const loadType = loadHarness.getRegisteredType<AntigravityConfig>("antigravity");

        const tracker = createFakeDelivery<AntigravityConfig>(
          { ...loadType.defaults().config, workspace: "~/work", scope: "thread" },
          { channelId: "chan-2", rootId: "root-2", eventId: "e-next", content: "Continue please" },
        );
        await loadType.run!(tracker.delivery);
        assert.deepEqual(await tracker.workingPromises[0], { ok: true });

        const peer = loadHarness.spawns[0].peer;
        const resumeCalls = peer.requests.filter((r) => r.method === "session/resume");
        const loadCalls = peer.requests.filter((r) => r.method === "session/load");
        const newCalls = peer.requests.filter((r) => r.method === "session/new");

        assert.equal(resumeCalls.length, mode === "missing-capability" ? 0 : 1);
        assert.equal(loadCalls.length, 1, `must fall back to session/load (${mode})`);
        assert.equal(loadCalls[0].params?.sessionId, "existing-sess-42");
        assert.equal(newCalls.length, 0);

        assert.deepEqual(tracker.steps, [{ tool: "writing reply", target: undefined }]);
        assert.deepEqual(tracker.namedTitles, ["Fresh Turn Title"]);
        assert.equal(loadHarness.replies.length, 1);
        assert.equal(loadHarness.replies[0].text, "Fresh answer");
      } finally {
        await loadHarness.dispose();
      }
    }
  });

  it("recovers transparently from stale sessions (-32603 on resume, -32002 on load) and workspace changes without stale cursor, while never swallowing -32000 auth errors", async () => {
    const plugin = await loadPlugin();

    const staleResumeHarness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      initialStorage: {
        [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
          "chan-s/root-s": {
            sessionId: "deleted-session-uuid",
            workspace: "/Users/alice/work",
            cursor: "stale-cursor-1",
            updatedAt: 2_000,
          },
        }),
      },
    });

    try {
      await plugin.apply(staleResumeHarness.ctx);
      const agentType = staleResumeHarness.getRegisteredType<AntigravityConfig>("antigravity");

      const tracker = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/work", scope: "thread" },
        { channelId: "chan-s", rootId: "root-s", eventId: "e-s", content: "Recover me" },
      );
      await agentType.run!(tracker.delivery);
      assert.deepEqual(await tracker.workingPromises[0], { ok: true });

      const peer = staleResumeHarness.spawns[0].peer;
      const methods = peer.requests.map((r) => r.method);
      assert.ok(methods.includes("session/resume"), "must attempt session/resume first");
      assert.ok(methods.includes("session/new"), "must fall back to session/new on -32603");
      assert.equal(
        methods.includes("session/load"),
        false,
        "must not fall back to session/load for a missing session -32603",
      );

      assert.equal(staleResumeHarness.restoredPrompts.length, 1);
      assert.equal(staleResumeHarness.restoredPrompts[0], "chan-s/root-s:cursor-1");

      const promptReq = peer.requests.find((r) => r.method === "session/prompt")!;
      const promptText = (promptReq.params?.prompt as Array<{ text: string }>)[0].text;
      assert.equal(promptText, "Recover me", "fresh session/new must NOT use stale cursor prefix");

      const saved = readBindings(staleResumeHarness.storageData, "agent-1");
      assert.equal(saved["chan-s/root-s"].sessionId, "fake-session-1");
      assert.equal(saved["chan-s/root-s"].cursor, "cursor-2");
    } finally {
      await staleResumeHarness.dispose();
    }

    const staleLoadHarness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      initialStorage: {
        [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
          "chan-l/root-l": {
            sessionId: "gone-load-session",
            workspace: "/Users/alice/work",
            cursor: "stale-cursor-load",
            updatedAt: 2_000,
          },
        }),
      },
      onSpawn: () => ({
        autoInitializeCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {}, load: {} },
        },
      }),
    });

    try {
      await plugin.apply(staleLoadHarness.ctx);
      const agentType = staleLoadHarness.getRegisteredType<AntigravityConfig>("antigravity");

      const tracker = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/work", scope: "thread" },
        { channelId: "chan-l", rootId: "root-l", eventId: "e-l", content: "Recover load" },
      );
      await agentType.run!(tracker.delivery);
      assert.deepEqual(await tracker.workingPromises[0], { ok: true });

      const peer = staleLoadHarness.spawns[0].peer;
      assert.equal(peer.requests.filter((r) => r.method === "session/load").length, 1);
      assert.equal(peer.requests.filter((r) => r.method === "session/new").length, 1);
      assert.equal(staleLoadHarness.restoredPrompts.length, 1);

      const promptReq = peer.requests.find((r) => r.method === "session/prompt")!;
      const promptText = (promptReq.params?.prompt as Array<{ text: string }>)[0].text;
      assert.equal(promptText, "Recover load");

      const saved = readBindings(staleLoadHarness.storageData, "agent-1");
      assert.equal(saved["chan-l/root-l"].sessionId, "fake-session-1");
    } finally {
      await staleLoadHarness.dispose();
    }

    const wsHarness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      initialStorage: {
        [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
          "chan-w/root-w": {
            sessionId: "old-ws-session",
            workspace: "/Users/alice/old-repo",
            cursor: "old-ws-cursor",
            updatedAt: 2_000,
          },
        }),
      },
      onSpawn: () => ({
        knownSessions: ["old-ws-session"],
      }),
    });

    try {
      await plugin.apply(wsHarness.ctx);
      const agentType = wsHarness.getRegisteredType<AntigravityConfig>("antigravity");

      const tracker = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/new-repo", scope: "thread" },
        { channelId: "chan-w", rootId: "root-w", eventId: "e-w", content: "New workspace prompt" },
      );
      await agentType.run!(tracker.delivery);
      assert.deepEqual(await tracker.workingPromises[0], { ok: true });

      const peer = wsHarness.spawns[0].peer;
      assert.equal(peer.requests.filter((r) => r.method === "session/resume").length, 0);
      assert.equal(peer.requests.filter((r) => r.method === "session/new").length, 1);
      assert.equal(wsHarness.restoredPrompts.length, 0);

      const promptReq = peer.requests.find((r) => r.method === "session/prompt")!;
      const promptText = (promptReq.params?.prompt as Array<{ text: string }>)[0].text;
      assert.equal(promptText, "New workspace prompt");

      const saved = readBindings(wsHarness.storageData, "agent-1");
      assert.equal(saved["chan-w/root-w"].sessionId, "fake-session-1");
      assert.equal(saved["chan-w/root-w"].workspace, "/Users/alice/new-repo");
    } finally {
      await wsHarness.dispose();
    }

    const authHarness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      initialStorage: {
        [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
          "chan-a/root-a": {
            sessionId: "auth-session-1",
            workspace: "/Users/alice/work",
            cursor: "auth-cursor-1",
            updatedAt: 2_000,
          },
        }),
      },
      onSpawn: () => ({
        handlers: {
          "session/resume": () => {
            throw new FakeRpcError(-32000, "Authentication required");
          },
        },
      }),
    });

    try {
      await plugin.apply(authHarness.ctx);
      const agentType = authHarness.getRegisteredType<AntigravityConfig>("antigravity");

      const tracker = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/work", scope: "thread" },
        { channelId: "chan-a", rootId: "root-a", eventId: "e-a", content: "Need auth" },
      );
      await assert.rejects(
        () => Promise.resolve(agentType.run!(tracker.delivery)),
        /Authentication required/i,
      );

      const peer = authHarness.spawns[0].peer;
      assert.equal(peer.requests.filter((r) => r.method === "session/new").length, 0, "must NOT fall back to session/new on -32000");
      assert.equal(authHarness.restoredPrompts.length, 1);
      assert.equal(authHarness.mcpServers[0].closed, true);

      const saved = readBindings(authHarness.storageData, "agent-1");
      assert.equal(saved["chan-a/root-a"].sessionId, "auth-session-1");
      assert.equal(saved["chan-a/root-a"].cursor, "auth-cursor-1");
    } finally {
      await authHarness.dispose();
    }
  });

  it("steers an active Turn via concurrent session/prompt when resolved (model, effort, runtime flags) match, keeping session open until all prompts settle", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];
    const promptSessions: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params) => {
            promptSessions.push(String(params.sessionId));
            return new Promise((resolve) => {
              promptResolvers.push(resolve);
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-steer",
        rootId: "root-steer",
        eventId: "e1",
        content: "Start task A",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      const peer = harness.spawns[0].peer;
      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Thinking about A" },
      });
      assert.deepEqual(d1.steps, [{ tool: "thinking", target: undefined }]);

      const d2 = createFakeDelivery<AntigravityConfig>(
        { ...cfg, model: "", effort: "" },
        {
          channelId: "chan-steer",
          rootId: "root-steer",
          eventId: "e2",
          content: "Actually pivot to B",
          model: "gemini-4-neon",
          effort: "high",
        },
      );
      await agentType.run!(d2.delivery);

      assert.deepEqual(d2.acknowledgedCalls, [{ steering: true }]);
      assert.equal(d1.supersededCount, 1, "earlier receipt must be superseded");
      assert.equal(d2.acceptedCount, 1);
      assert.equal(d2.workingPromises.length, 1);

      assert.equal(promptResolvers.length, 2);
      assert.deepEqual(promptSessions, ["fake-session-1", "fake-session-1"]);
      assert.equal(harness.mcpServers.length, 1);
      assert.equal(harness.mcpServers[0].closed, false);
      assert.equal(peer.requests.filter((r) => r.method === "session/new").length, 1);
      assert.equal(peer.requests.filter((r) => r.method === "session/close").length, 0);

      const promptReqs = peer.requests.filter((r) => r.method === "session/prompt");
      assert.equal(
        (promptReqs[1].params?.prompt as Array<{ text: string }>)[0].text,
        "[since cursor-1] Actually pivot to B",
      );

      d1.abortController.abort();
      assert.equal(
        peer.notifications.filter((n) => n.method === "session/cancel").length,
        0,
        "superseded delivery abort must not cancel active steered session",
      );

      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "tool_call",
        name: "write_file",
        status: "in_progress",
        rawInput: { file_path: "/Users/alice/work/b.ts" },
      });
      assert.deepEqual(d2.steps, [
        { tool: "Steering", target: undefined },
        { tool: "write_file", target: "b.ts" },
      ]);

      promptResolvers[0]({ stopReason: "end_turn" });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(harness.mcpServers[0].closed, false, "MCP must stay open while steer prompt is in flight");
      assert.equal(peer.requests.filter((r) => r.method === "session/close").length, 0);

      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Completed pivoted task B" },
      });
      promptResolvers[1]({ stopReason: "end_turn" });

      assert.deepEqual(await d2.workingPromises[0], { ok: true });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      assert.equal(harness.replies.length, 1);
      assert.equal(harness.replies[0].text, "Completed pivoted task B");
      assert.equal(harness.mcpServers[0].closed, true);
      assert.equal(peer.requests.filter((r) => r.method === "session/close").length, 1);

      const saved = readBindings(harness.storageData, "agent-1");
      assert.equal(saved["chan-steer/root-steer"].sessionId, "fake-session-1");
      assert.equal(saved["chan-steer/root-steer"].cursor, "cursor-2");
    } finally {
      await harness.dispose();
    }
  });

  it("queues a follow-up delivery behind the active Turn when resolved model or effort differs, then resumes with the new settings", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];
    const promptTexts: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            const sid = String(params.sessionId);
            const text = (params.prompt as Array<{ text: string }>)[0]?.text ?? "";
            promptTexts.push(text);
            return new Promise((resolve) => {
              promptResolvers.push((val) => {
                peer.emitSessionUpdate(sid, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Reply ${promptTexts.length}` },
                });
                resolve(val);
              });
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const baseCfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-q",
        rootId: "root-q",
        eventId: "e1",
        content: "Turn 1 work",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      const d2 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-q",
        rootId: "root-q",
        eventId: "e2",
        content: "Turn 2 with flash low",
        model: "gemini-3.8-flash",
        effort: "low",
      });
      await agentType.run!(d2.delivery);

      const d3 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-q",
        rootId: "root-q",
        eventId: "e3",
        content: "Turn 3 with flash medium",
        model: "gemini-3.8-flash",
        effort: "medium",
      });
      await agentType.run!(d3.delivery);

      const peer = harness.spawns[0].peer;
      assert.equal(d1.supersededCount, 0, "queued delivery must not supersede active Turn");
      assert.deepEqual(d2.acknowledgedCalls, [undefined], "queued delivery must not pass steering: true");
      assert.equal(d2.workingPromises.length, 1);
      assert.equal(d2.acceptedCount, 0, "queued delivery must not accept before Turn 1 finishes");
      assert.equal(promptResolvers.length, 1, "no second session/prompt until Turn 1 finishes");
      assert.equal(peer.requests.filter((r) => r.method === "session/resume").length, 0);

      promptResolvers[0]({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("Turn 2 with flash low"));
      });

      assert.equal(d2.acceptedCount, 1);
      assert.equal(d3.acceptedCount, 0, "Turn 3 must wait for Turn 2");
      assert.equal(peer.requests.filter((r) => r.method === "session/resume").length, 1);
      assert.equal(promptTexts[1], "[since cursor-1] Turn 2 with flash low");

      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await d2.workingPromises[0], { ok: true });

      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("Turn 3 with flash medium"));
      });

      assert.equal(d3.acceptedCount, 1);
      assert.equal(promptTexts[2], "[since cursor-2] Turn 3 with flash medium");

      promptResolvers[2]({ stopReason: "end_turn" });
      assert.deepEqual(await d3.workingPromises[0], { ok: true });

      const configReqs = peer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => ({ configId: r.params?.configId, value: r.params?.value }));
      assert.ok(
        configReqs.some((c) => c.configId === "model" && c.value === "gemini-3.8-flash"),
        "Turn 2 must switch model to gemini-3.8-flash",
      );
      assert.ok(
        configReqs.some((c) => c.configId === "thought_level" && c.value === "low"),
        "Turn 2 must switch thought_level to low",
      );
      assert.ok(
        configReqs.some((c) => c.configId === "thought_level" && c.value === "medium"),
        "Turn 3 must switch thought_level to medium",
      );

      const saved = readBindings(harness.storageData, "agent-1");
      assert.equal(saved["chan-q/root-q"].cursor, "cursor-3");
      assert.equal(harness.mcpServers.every((m) => m.closed), true);
    } finally {
      await harness.dispose();
    }
  });

  it("isolates concurrent conversations on the same agent so pre-handoff failure in one restores only its cursor without disrupting other active Turns", async () => {
    const plugin = await loadPlugin();
    let newCallCount = 0;
    const promptResolvers = new Map<string, (val: unknown) => void>();

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            newCallCount += 1;
            if (newCallCount === 2) {
              throw new FakeRpcError(-32603, "Session B startup failed");
            }
            const id = `concurrent-sess-${newCallCount}`;
            return {
              sessionId: id,
              configOptions: [
                {
                  id: "mode",
                  currentValue: "auto",
                  options: [{ value: "auto", name: "Auto" }],
                },
              ],
            };
          },
          "session/prompt": (params, _req, peer) => {
            const sid = String(params.sessionId);
            return new Promise((resolve) => {
              promptResolvers.set(sid, (val) => {
                peer.emitSessionUpdate(sid, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Done ${sid}` },
                });
                resolve(val);
              });
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
      };

      const convA = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-iso",
        rootId: "thread-A",
        eventId: "e-a",
        content: "Work on A",
      });
      await agentType.run!(convA.delivery);
      assert.ok(promptResolvers.has("concurrent-sess-1"));
      assert.equal(harness.spawns.length, 1);

      const convB = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-iso",
        rootId: "thread-B",
        eventId: "e-b",
        content: "Work on B",
      });
      await assert.rejects(
        () => Promise.resolve(agentType.run!(convB.delivery)),
        /Session B startup failed/,
      );

      assert.deepEqual(harness.restoredPrompts, ["chan-iso/thread-B:cursor-2"]);
      assert.equal(harness.mcpServers.length, 2);
      assert.equal(harness.mcpServers[0].closed, false, "Conversation A MCP server must remain open");
      assert.equal(harness.mcpServers[1].closed, true, "Conversation B MCP server must be closed");
      assert.equal(harness.spawns[0].peer.killed, false, "shared front process must remain alive");

      const convC = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-iso",
        rootId: "thread-C",
        eventId: "e-c",
        content: "Work on C",
      });
      await agentType.run!(convC.delivery);
      assert.ok(promptResolvers.has("concurrent-sess-3"));
      assert.equal(harness.spawns.length, 1, "all concurrent conversations share the warm front process");

      promptResolvers.get("concurrent-sess-1")!({ stopReason: "end_turn" });
      promptResolvers.get("concurrent-sess-3")!({ stopReason: "end_turn" });

      const [resA, resC] = await Promise.all([
        convA.workingPromises[0],
        convC.workingPromises[0],
      ]);
      assert.deepEqual(resA, { ok: true });
      assert.deepEqual(resC, { ok: true });

      const saved = readBindings(harness.storageData, "agent-1");
      assert.equal(saved["chan-iso/thread-A"].sessionId, "concurrent-sess-1");
      assert.equal(saved["chan-iso/thread-B"], undefined, "failed B must not be saved");
      assert.equal(saved["chan-iso/thread-C"].sessionId, "concurrent-sess-3");
      assert.equal(harness.mcpServers.every((m) => m.closed), true);
    } finally {
      await harness.dispose();
    }
  });

  it("reports active ('Working') and saved ('Idle') conversations via sessions.list and sessions.subscribe read-only without spawning processes", async () => {
    const plugin = await loadPlugin();
    let finishPrompt!: (val: unknown) => void;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      initialStorage: {
        [`${STORAGE_PREFIX}agent-1`]: JSON.stringify({
          "chan-1/root-old": {
            sessionId: "saved-sess-old",
            workspace: "/Users/alice/work",
            cursor: "c-old",
            updatedAt: 10_000,
          },
          "chan-general": {
            sessionId: "saved-sess-chan",
            workspace: "/Users/alice/work",
            cursor: "c-chan",
            updatedAt: 20_000,
          },
        }),
      },
      onSpawn: () => ({
        knownSessions: ["saved-sess-old", "saved-sess-chan"],
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              finishPrompt = resolve;
            }),
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.ok(agentType.sessions, "Harness must expose sessions");

      const initialList = agentType.sessions.list("agent-1");
      assert.equal(harness.spawns.length, 0, "sessions.list must never spawn processes");
      assert.equal(harness.runCommandCalls.length, 0, "sessions.list must never run commands");
      assert.deepEqual(initialList, [
        { channelId: "chan-general", at: 20_000, status: "Idle" },
        { channelId: "chan-1", root: "root-old", at: 10_000, status: "Idle" },
      ]);
      assert.deepEqual(agentType.sessions.list("unknown-agent"), []);

      let notifications = 0;
      const unsubscribe = agentType.sessions.subscribe(() => {
        notifications += 1;
      });

      const d1 = createFakeDelivery<AntigravityConfig>(
        { ...agentType.defaults().config, workspace: "~/work", scope: "thread" },
        { channelId: "chan-1", rootId: "root-old", eventId: "e-resume", content: "Wake up" },
      );
      await agentType.run!(d1.delivery);

      const notificationsWhileWorking = notifications;
      assert.ok(notificationsWhileWorking >= 1, "starting a Turn must notify sessions.subscribe");

      const activeList = agentType.sessions.list("agent-1");
      assert.equal(activeList.length, 2, "resumed active conversation must not be duplicated");
      const workingEntry = activeList.find(
        (s) => s.channelId === "chan-1" && s.root === "root-old",
      );
      const idleEntry = activeList.find((s) => s.channelId === "chan-general");
      assert.equal(workingEntry?.status, "Working");
      assert.equal(idleEntry?.status, "Idle");

      finishPrompt({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.ok(
        notifications > notificationsWhileWorking,
        "completing a Turn must notify sessions.subscribe",
      );

      const postList = agentType.sessions.list("agent-1");
      assert.equal(postList.length, 2);
      assert.equal(
        postList.find((s) => s.channelId === "chan-1" && s.root === "root-old")?.status,
        "Idle",
      );

      const countAtUnsub = notifications;
      unsubscribe();
      await agentType.retire!("agent-1");
      assert.equal(notifications, countAtUnsub, "unsubscribed listener must not fire");
      assert.deepEqual(agentType.sessions.list("agent-1"), []);
    } finally {
      await harness.dispose();
    }
  });

  it("handles aborted queued deliveries and non-current steer deliveries without disrupting the active Turn", async () => {
    const plugin = await loadPlugin();
    let finishTurn1!: (val: unknown) => void;
    let promptCount = 0;
    let makeNonCurrentOnTurnPrompt: (() => void) | undefined;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () => {
            promptCount += 1;
            return new Promise((resolve) => {
              finishTurn1 = resolve;
            });
          },
        },
      }),
    });

    const origTurnPrompt = harness.ctx.agents.harness.turnPrompt;
    (harness.ctx.agents as { harness: unknown }).harness = {
      ...harness.ctx.agents.harness,
      turnPrompt: async (d: never, conv: never, opts?: never) => {
        const p = await origTurnPrompt(d, conv, opts);
        makeNonCurrentOnTurnPrompt?.();
        return p;
      },
    };

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-edge",
        rootId: "root-edge",
        eventId: "e1",
        content: "Active turn",
      });
      await agentType.run!(d1.delivery);

      const nonCurrentSteer = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-edge",
        rootId: "root-edge",
        eventId: "e-stale-steer",
        content: "Stale steer",
      });
      makeNonCurrentOnTurnPrompt = () => {
        nonCurrentSteer.setCurrent(false);
        makeNonCurrentOnTurnPrompt = undefined;
      };
      await agentType.run!(nonCurrentSteer.delivery);
      assert.equal(nonCurrentSteer.ignoredRefusals.length, 1);
      assert.equal(d1.supersededCount, 0, "non-current steer must not supersede active Turn");
      assert.equal(promptCount, 1);
      assert.equal(harness.restoredPrompts.length, 1);

      const queuedAborted = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-edge",
        rootId: "root-edge",
        eventId: "e-q-abort",
        content: "Cancelled while queued",
        model: "gemini-3.8-flash",
      });
      await agentType.run!(queuedAborted.delivery);
      queuedAborted.abortController.abort();
      assert.deepEqual(await queuedAborted.workingPromises[0], { ok: true, stopped: true });

      finishTurn1({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(promptCount, 1, "aborted queued delivery must never send session/prompt");
    } finally {
      await harness.dispose();
    }
  });

  it("resets accumulated assistantText on mid-turn steer so stale pre-steer text is never double-posted via kit.reply", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              promptResolvers.push(resolve);
            }),
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-steer-reset",
        rootId: "root-reset-1",
        eventId: "e-r1",
        content: "Answer via Buzz send",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      const peer = harness.spawns[0].peer;
      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Stale pre-steer answer already posted" },
      });

      const mcpUrl = harness.mcpServers[0].url;
      await harness.invokeMcp(mcpUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send", arguments: { text: "Stale pre-steer answer already posted" } },
      });

      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-steer-reset",
        rootId: "root-reset-1",
        eventId: "e-r2",
        content: "Never mind, nothing else needed",
      });
      await agentType.run!(d2.delivery);
      assert.equal(promptResolvers.length, 2);

      promptResolvers[0]({ stopReason: "end_turn" });
      promptResolvers[1]({ stopReason: "end_turn" });

      assert.deepEqual(await d2.workingPromises[0], { ok: true });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.equal(
        harness.replies.length,
        0,
        "kit.reply must NOT double-post stale pre-steer assistant text from Prompt 1",
      );

      promptResolvers.length = 0;
      const d3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-steer-reset",
        rootId: "root-reset-2",
        eventId: "e-r3",
        content: "First attempt",
      });
      await agentType.run!(d3.delivery);
      assert.equal(promptResolvers.length, 1);

      const session2 = (
        peer.requests
          .filter((r) => r.method === "session/prompt")
          .at(-1)?.params?.sessionId as string
      );
      peer.emitSessionUpdate(session2, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OLD_TEXT_DO_NOT_INCLUDE" },
      });

      const d4 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-steer-reset",
        rootId: "root-reset-2",
        eventId: "e-r4",
        content: "Pivot to fresh answer",
      });
      await agentType.run!(d4.delivery);
      assert.equal(promptResolvers.length, 2);

      promptResolvers[0]({ stopReason: "end_turn" });
      peer.emitSessionUpdate(session2, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Fresh post-steer reply" },
      });
      promptResolvers[1]({ stopReason: "end_turn" });

      assert.deepEqual(await d4.workingPromises[0], { ok: true });
      assert.deepEqual(await d3.workingPromises[0], { ok: true });
      assert.equal(harness.replies.length, 1);
      assert.equal(harness.replies[0].text, "Fresh post-steer reply");
    } finally {
      await harness.dispose();
    }
  });

  it("ignores TimeoutError delivery.signal aborts on active and queued turns while keeping interruptible Stop functional", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              promptResolvers.push(resolve);
            }),
        },
        notificationHandlers: {
          "session/cancel": () => {
            promptResolvers.at(-1)?.({ stopReason: "cancelled" });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const baseCfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-timeout",
        rootId: "root-timeout-1",
        eventId: "e-to-1",
        content: "Long active turn",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      const d2 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-timeout",
        rootId: "root-timeout-1",
        eventId: "e-to-2",
        content: "Queued follow-up turn",
        model: "gemini-3.8-flash",
      });
      await agentType.run!(d2.delivery);

      d1.abortController.abort(new DOMException("The operation timed out.", "TimeoutError"));
      d2.abortController.abort(new DOMException("The operation timed out.", "TimeoutError"));
      await new Promise((r) => setTimeout(r, 15));

      const peer = harness.spawns[0].peer;
      assert.equal(
        peer.notifications.filter((n) => n.method === "session/cancel").length,
        0,
        "TimeoutError on delivery.signal must not cancel active or queued turns",
      );

      promptResolvers[0]({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      const deadline = Date.now() + 2000;
      while (promptResolvers.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(promptResolvers.length, 2, "queued turn must still run after delivery timeout");

      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await d2.workingPromises[0], { ok: true });

      const d3 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-timeout",
        rootId: "root-timeout-2",
        eventId: "e-to-3",
        content: "Manually stopped turn",
      });
      await agentType.run!(d3.delivery);
      assert.equal(promptResolvers.length, 3);
      assert.ok(d3.interruptCallbacks.length > 0);
      await d3.interruptCallbacks[d3.interruptCallbacks.length - 1]();
      assert.deepEqual(await d3.workingPromises[0], { ok: true, stopped: true });
      assert.ok(
        peer.notifications.some((n) => n.method === "session/cancel"),
        "explicit Stop via interruptible callback must still send session/cancel",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("persists explicit model and thinking overrides per thread across cleared composer picks, mid-turn steering, and New session reset", async () => {
    const plugin = await loadPlugin();
    let holdNextPrompt = false;
    const heldResolvers: Array<(val: unknown) => void> = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () => {
            if (holdNextPrompt) {
              return new Promise((resolve) => {
                heldResolvers.push(resolve);
              });
            }
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const baseCfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      // Turn 1 in Thread A sets an explicit composer override.
      const d1 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-a",
        eventId: "e-st-1",
        model: "gemini-3.8-flash",
        effort: "medium",
        content: "Use flash medium for this thread",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      const savedAfterD1 = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(savedAfterD1["chan-sticky/root-sticky-a"]?.model, "gemini-3.8-flash");
      assert.equal(savedAfterD1["chan-sticky/root-sticky-a"]?.effort, "medium");

      // Turn 2 in Thread A arrives after Buzz resets the composer picker (empty model/effort).
      // Because session/resume restores flash/medium on the server, no revert to neon/high occurs.
      const reqStartD2 = peer.requests.length;
      const d2 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-a",
        eventId: "e-st-2",
        model: "",
        effort: "",
        content: "Follow up in Thread A",
      });
      await agentType.run!(d2.delivery);
      assert.deepEqual(await d2.workingPromises[0], { ok: true });
      const d2ConfigCalls = peer.requests
        .slice(reqStartD2)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(d2ConfigCalls, []);
      const savedAfterD2 = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(savedAfterD2["chan-sticky/root-sticky-a"]?.model, "gemini-3.8-flash");
      assert.equal(savedAfterD2["chan-sticky/root-sticky-a"]?.effort, "medium");

      // Cold restart / stale session recovery with empty composer picker still restores
      // Thread A's persisted sticky model & effort on fresh session/new.
      const coldHarness = createFakeBuzzContext({
        homeDir: "/Users/alice",
        initialStorage: Object.fromEntries(harness.storageData),
      });
      try {
        await plugin.apply(coldHarness.ctx);
        const coldType = coldHarness.getRegisteredType<AntigravityConfig>("antigravity");
        const dCold = createFakeDelivery<AntigravityConfig>(baseCfg, {
          channelId: "chan-sticky",
          rootId: "root-sticky-a",
          eventId: "e-st-cold",
          model: "",
          effort: "",
          content: "Cold follow up in Thread A",
        });
        await coldType.run!(dCold.delivery);
        assert.deepEqual(await dCold.workingPromises[0], { ok: true });
        const coldConfigCalls = coldHarness.spawns[0].peer.requests
          .filter((r) => r.method === "session/set_config_option")
          .map((r) => [r.params?.configId, r.params?.value]);
        assert.deepEqual(coldConfigCalls, [
          ["mode", "auto"],
          ["model", "gemini-3.8-flash"],
          ["thought_level", "medium"],
        ]);
      } finally {
        await coldHarness.dispose();
      }

      // Turn 3 in Thread A switches to a different model without explicit effort;
      // stale sticky effort ("medium") must NOT leak from flash.
      const reqStartD3 = peer.requests.length;
      const d3 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-a",
        eventId: "e-st-3",
        model: "gemini-pro-orchestrator",
        effort: "",
        content: "Switch to orchestrator",
      });
      await agentType.run!(d3.delivery);
      assert.deepEqual(await d3.workingPromises[0], { ok: true });
      const d3ConfigCalls = peer.requests
        .slice(reqStartD3)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(d3ConfigCalls, [["model", "gemini-pro-orchestrator"]]);

      // Turn 4 in Thread A with empty picker stays on orchestrator without reverting or leaking effort.
      const reqStartD4 = peer.requests.length;
      const d4 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-a",
        eventId: "e-st-4",
        model: "",
        effort: "",
        content: "Follow up on orchestrator",
      });
      await agentType.run!(d4.delivery);
      assert.deepEqual(await d4.workingPromises[0], { ok: true });
      const d4ConfigCalls = peer.requests
        .slice(reqStartD4)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(d4ConfigCalls, []);
      const savedAfterD4 = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(savedAfterD4["chan-sticky/root-sticky-a"]?.model, "gemini-pro-orchestrator");
      assert.equal(savedAfterD4["chan-sticky/root-sticky-a"]?.effort, undefined);

      // Thread B remains unaffected and uses agent defaults.
      const reqStartB = peer.requests.length;
      const dB = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-b",
        eventId: "e-st-b1",
        model: "",
        effort: "",
        content: "Separate thread uses defaults",
      });
      await agentType.run!(dB.delivery);
      assert.deepEqual(await dB.workingPromises[0], { ok: true });
      const dBConfigCalls = peer.requests
        .slice(reqStartB)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(dBConfigCalls, [["mode", "auto"]]);

      // Mid-turn steer: empty follow-up inherits the in-flight turn's sticky model/effort and steers.
      holdNextPrompt = true;
      const dC1 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-c",
        eventId: "e-st-c1",
        model: "gemini-3.8-flash",
        effort: "low",
        content: "Start active override turn",
      });
      await agentType.run!(dC1.delivery);
      assert.equal(heldResolvers.length, 1);

      const dC2 = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-c",
        eventId: "e-st-c2",
        model: "",
        effort: "",
        content: "Steer while active",
      });
      await agentType.run!(dC2.delivery);
      assert.deepEqual(dC2.acknowledgedCalls, [{ steering: true }]);
      assert.equal(heldResolvers.length, 2, "must steer live session instead of queueing");
      heldResolvers[0]({ stopReason: "end_turn" });
      heldResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await dC2.workingPromises[0], { ok: true });
      assert.deepEqual(await dC1.workingPromises[0], { ok: true });
      holdNextPrompt = false;

      // New session clears Thread A's sticky model/effort back to agent defaults.
      const agent = createFakeAgent(baseCfg);
      await agentType.sessionControls!.run(
        agent,
        { channelId: "chan-sticky", root: "root-sticky-a" },
        "new",
      );

      const reqStartReset = peer.requests.length;
      const dAfterReset = createFakeDelivery<AntigravityConfig>(baseCfg, {
        channelId: "chan-sticky",
        rootId: "root-sticky-a",
        eventId: "e-st-5",
        model: "",
        effort: "",
        content: "Fresh session uses defaults again",
      });
      await agentType.run!(dAfterReset.delivery);
      assert.deepEqual(await dAfterReset.workingPromises[0], { ok: true });
      const resetConfigCalls = peer.requests
        .slice(reqStartReset)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(resetConfigCalls, [["mode", "auto"]]);
      const savedAfterReset = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(savedAfterReset["chan-sticky/root-sticky-a"]?.model, undefined);
      assert.equal(savedAfterReset["chan-sticky/root-sticky-a"]?.effort, undefined);
    } finally {
      await harness.dispose();
    }
  });

  it("frames <buzz-event> steers into <new-message-arrived-while-you-were-working>, preserves cache without re-calling Delivery.route, and scopes prompt errors per sequence", async () => {
    const plugin = await loadPlugin();
    const promptsSent: string[] = [];
    let promptIndex = 0;
    let rejectPrompt1!: (err: Error) => void;
    let resolvePrompt2!: (res: { stopReason: string }) => void;
    let prompt1Started!: () => void;
    const prompt1StartedPromise = new Promise<void>((r) => {
      prompt1Started = r;
    });
    let prompt2Started!: () => void;
    const prompt2StartedPromise = new Promise<void>((r) => {
      prompt2Started = r;
    });

    const harness = createFakeBuzzContext({
      harnessOverrides: {
        turnPrompt: async (delivery, conversation) => {
          const text =
            delivery.trigger.type === "mention" ? delivery.trigger.event.content : "wake";
          const ev =
            delivery.trigger.type === "mention"
              ? delivery.trigger.event
              : { id: "wake", pubkey: "owner-1", content: "wake" };
          return {
            text: `<context>\nChannel: #${conversation.channel}\n</context>\n<buzz-event>\n${JSON.stringify({ id: ev.id, pubkey: ev.pubkey })}\nRequest: ${JSON.stringify(text)}\n</buzz-event>`,
            cursor: `cur-${ev.id}`,
            restore: () => {},
          };
        },
      },
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            promptIndex += 1;
            const sessionId = String(params.sessionId);
            const blocks = params.prompt as Array<{ type: string; text?: string }>;
            promptsSent.push(blocks.map((b) => b.text ?? "").join(""));
            if (promptIndex === 1) {
              prompt1Started();
              return await new Promise((_resolve, reject) => {
                rejectPrompt1 = reject;
              });
            }
            prompt2Started();
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steered reply wins" },
            });
            return await new Promise((resolve) => {
              resolvePrompt2 = resolve;
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        model: "route:auto",
      };

      let routeCount = 0;
      const d1 = createFakeDelivery(cfg, {
        channelId: "chan-steer-xml",
        rootId: "root-steer-xml",
        eventId: "e1",
        content: "Initial work",
        route: async () => {
          routeCount += 1;
          return { model: "gemini-4-pro", effort: "medium" };
        },
      });
      await agentType.run!(d1.delivery);
      await prompt1StartedPromise;

      const dSteer = createFakeDelivery(cfg, {
        channelId: "chan-steer-xml",
        rootId: "root-steer-xml",
        eventId: "e2",
        content: "Focus on tests now",
        route: async () => {
          routeCount += 1;
          return { model: "gemini-4-flash", effort: "low" };
        },
      });
      await agentType.run!(dSteer.delivery);
      await prompt2StartedPromise;

      // Prompt 1 rejects just before prompt 2 succeeds cleanly -> turn must succeed
      rejectPrompt1(new Error("stale prompt 1 transient failure"));
      resolvePrompt2({ stopReason: "end_turn" });

      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.deepEqual(await dSteer.workingPromises[0], { ok: true });
      assert.equal(routeCount, 1, "Steering must not re-call Delivery.route");
      assert.ok(promptsSent[1].includes("<new-message-arrived-while-you-were-working>"));
      assert.ok(!promptsSent[1].includes("<buzz-event>"));
      assert.ok(promptsSent[1].includes("Note: A new message arrived while you were working."));
      assert.equal(harness.replies[0]?.text, "Steered reply wins");
    } finally {
      await harness.dispose();
    }
  });

  it("uses assigned conversationFolder as cwd, passes home workspace via --add-dir + systemPrompt, and keeps multiple worktrees warm side by side", async () => {
    const plugin = await loadPlugin();
    let resolveWorktreeATurn!: () => void;
    const worktreeATurnGate = new Promise<void>((r) => {
      resolveWorktreeATurn = r;
    });
    let worktreeAStarted!: () => void;
    const worktreeAStartedPromise = new Promise<void>((r) => {
      worktreeAStarted = r;
    });
    let promptCount = 0;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/.buzz", "/work/tree-a", "/work/tree-b"],
      onSpawn: () => ({
        handlers: {
          "session/prompt": async () => {
            promptCount += 1;
            if (promptCount === 1) {
              worktreeAStarted();
              await worktreeATurnGate;
            }
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg = agentType.defaults().config;

      await harness.ctx.agents.assignConversationFolder!(
        "agent-1",
        { channelId: "chan-wt", root: "root-a" },
        "/work/tree-a",
      );
      await harness.ctx.agents.assignConversationFolder!(
        "agent-1",
        { channelId: "chan-wt", root: "root-b" },
        "/work/tree-b",
      );

      await agentType.sessions!.ready!("agent-1", "chan-wt/root-a");

      const dA = createFakeDelivery(cfg, {
        channelId: "chan-wt",
        rootId: "root-a",
        eventId: "wt-a-1",
        content: "Work in tree A",
      });
      const dB = createFakeDelivery(cfg, {
        channelId: "chan-wt",
        rootId: "root-b",
        eventId: "wt-b-1",
        content: "Work in tree B",
      });

      const runA = agentType.run!(dA.delivery);
      await worktreeAStartedPromise;
      await agentType.run!(dB.delivery);
      await dB.workingPromises[0];

      assert.equal(harness.spawns.length, 2);
      assert.equal(harness.spawns[0].options.cwd, "/work/tree-a");
      assert.deepEqual(harness.spawns[0].options.args, [
        "--add-dir",
        "/Users/alice/.buzz",
      ]);
      assert.equal(harness.spawns[1].options.cwd, "/work/tree-b");
      assert.deepEqual(harness.spawns[1].options.args, [
        "--add-dir",
        "/Users/alice/.buzz",
      ]);
      assert.equal(harness.systemPromptCalls[0]?.workspace, "/Users/alice/.buzz");
      assert.equal(
        harness.spawns[0].peer.killed,
        false,
        "Starting tree-b for the same agent must not kill active/warm tree-a process",
      );

      resolveWorktreeATurn();
      await runA;
      assert.deepEqual(await dA.workingPromises[0], { ok: true });
    } finally {
      await harness.dispose();
    }
  });

  it("parses and strips /queue and /q prefixes across plain text, Buzz mentions, and <buzz-event> XML prompts", () => {
    assert.deepEqual(parseQueuePrefix("/queue run tests"), {
      queued: true,
      stripped: "run tests",
    });
    assert.deepEqual(parseQueuePrefix("/q check logs"), {
      queued: true,
      stripped: "check logs",
    });
    assert.deepEqual(parseQueuePrefix("  /QUEUE\nline 1\nline 2"), {
      queued: true,
      stripped: "line 1\nline 2",
    });
    assert.deepEqual(
      parseQueuePrefix("[@Antigravity](nostr:npub1abc123) /queue run tests"),
      {
        queued: true,
        stripped: "[@Antigravity](nostr:npub1abc123) run tests",
      },
    );
    assert.deepEqual(
      parseQueuePrefix("/q [@Antigravity](nostr:npub1abc123) run tests"),
      {
        queued: true,
        stripped: "[@Antigravity](nostr:npub1abc123) run tests",
      },
    );
    assert.deepEqual(parseQueuePrefix("@Antigravity /q\nnext task"), {
      queued: true,
      stripped: "@Antigravity\nnext task",
    });

    // Negative cases: non-prefix, partial word match, or bare command with no body
    for (const unchanged of [
      "/query select 1",
      "/quick check",
      "/queueing theory",
      "please check /queue status",
      "/q",
      "/queue   ",
      "[@Antigravity](nostr:npub1abc123) /q   ",
    ]) {
      assert.deepEqual(parseQueuePrefix(unchanged), {
        queued: false,
        stripped: unchanged,
      });
    }

    // Buzz XML <buzz-event> rewriting preserves angle-bracket escaping and leaves other sections alone
    const xmlTurn = [
      "<thread-context>",
      '{"messages":[{"id":"m0","content":"/queue earlier context stays verbatim"}]}',
      "</thread-context>",
      "",
      "<context>",
      "Scope: thread",
      "</context>",
      "",
      "<buzz-event>",
      '{"id":"e2","pubkey":"owner","kind":9,"content":"/queue check \\u003ctag\\u003e next"}',
      "</buzz-event>",
    ].join("\n");
    const strippedXml = stripQueuePrefixFromTurnPrompt(xmlTurn);
    assert.ok(
      strippedXml.includes("/queue earlier context stays verbatim"),
      "thread-context must remain untouched",
    );
    assert.ok(
      strippedXml.includes(
        '{"id":"e2","pubkey":"owner","kind":9,"content":"check \\u003ctag\\u003e next"}',
      ),
      "<buzz-event> JSON content must have /queue stripped with < and > escaped",
    );

    // Non-event XML wakes remain untouched
    const wakeXml = "<wake>\n/queue synthetic wake\n</wake>";
    assert.equal(stripQueuePrefixFromTurnPrompt(wakeXml), wakeXml);

    // Plain-text prompts strip cleanly
    assert.equal(stripQueuePrefixFromTurnPrompt("/q follow up"), "follow up");
  });

  it("queues /queue and /q follow-ups behind an active Turn despite matching settings, strips the prefix, updates Queued/Starting steps, and strips on idle turns", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];
    const promptTexts: string[] = [];
    let xmlCursorSeq = 1;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      harnessOverrides: {
        turnPrompt: async (delivery, conversation) => {
          const cursor = `xml-cursor-${xmlCursorSeq++}`;
          const ev =
            delivery.trigger.type === "mention"
              ? delivery.trigger.event
              : { id: "w", pubkey: "host", kind: 9, content: "" };
          const text = [
            "<context>",
            `Scope: thread`,
            "</context>",
            "",
            "<buzz-event>",
            JSON.stringify({
              id: ev.id,
              pubkey: ev.pubkey,
              kind: ev.kind,
              content: ev.content,
            }),
            "</buzz-event>",
          ].join("\n");
          return {
            text,
            cursor,
            restore: () => {
              harness.restoredPrompts.push(`${conversation.key}:${cursor}`);
            },
          };
        },
      },
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            const sid = String(params.sessionId);
            const text = (params.prompt as Array<{ text: string }>)[0]?.text ?? "";
            promptTexts.push(text);
            return new Promise((resolve) => {
              promptResolvers.push((val) => {
                peer.emitSessionUpdate(sid, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Done ${promptTexts.length}` },
                });
                resolve(val);
              });
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      // Turn 1 starts active
      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-qp",
        rootId: "root-qp",
        eventId: "e1",
        content: "Active work",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      // Follow-up #1 with /queue (same model/effort/flags) must queue, not steer
      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-qp",
        rootId: "root-qp",
        eventId: "e2",
        content: "/queue first queued task",
      });
      await agentType.run!(d2.delivery);

      // Follow-up #2 with [@Agent](nostr:npub1...) /q must queue at position #2
      const d3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-qp",
        rootId: "root-qp",
        eventId: "e3",
        content: "[@Antigravity](nostr:npub1abc) /q second queued task",
      });
      await agentType.run!(d3.delivery);

      // Follow-up #3 with /q at position #3 (will be kept after d2 is cancelled)
      const d4 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-qp",
        rootId: "root-qp",
        eventId: "e4",
        content: "/q third queued task",
      });
      await agentType.run!(d4.delivery);

      assert.equal(d1.supersededCount, 0, "queued deliveries must not supersede active turn");
      assert.deepEqual(d2.acknowledgedCalls, [undefined]);
      assert.deepEqual(d3.acknowledgedCalls, [undefined]);
      assert.equal(promptResolvers.length, 1, "active turn must remain the only in-flight prompt");

      assert.deepEqual(d2.steps, [{ tool: "Queued", target: "waiting for current turn" }]);
      assert.deepEqual(d3.steps, [{ tool: "Queued", target: "#2 in queue" }]);
      assert.deepEqual(d4.steps, [{ tool: "Queued", target: "#3 in queue" }]);

      // Cancel d2 via its Stop callback; d3 and d4 must shift up and refresh their queue steps
      await d2.interruptCallbacks[0]!();
      assert.deepEqual(await d2.workingPromises[0], { ok: true, stopped: true });
      assert.deepEqual(d3.steps, [
        { tool: "Queued", target: "#2 in queue" },
        { tool: "Queued", target: "waiting for current turn" },
      ]);
      assert.deepEqual(d4.steps, [
        { tool: "Queued", target: "#3 in queue" },
        { tool: "Queued", target: "#2 in queue" },
      ]);

      // Finish Turn 1 -> d3 dequeues, transitions to Starting, d4 shifts to waiting, prompt has /q stripped
      promptResolvers[0]({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("second queued task"));
      });

      assert.deepEqual(d3.steps.slice(0, 3), [
        { tool: "Queued", target: "#2 in queue" },
        { tool: "Queued", target: "waiting for current turn" },
        { tool: "Starting", target: undefined },
      ]);
      assert.deepEqual(d4.steps, [
        { tool: "Queued", target: "#3 in queue" },
        { tool: "Queued", target: "#2 in queue" },
        { tool: "Queued", target: "waiting for current turn" },
      ]);
      assert.ok(
        promptTexts[1].includes('"content":"[@Antigravity](nostr:npub1abc) second queued task"'),
        "queued /q prefix must be stripped from <buzz-event> JSON content",
      );
      assert.equal(promptTexts[1].includes("/q "), false);

      // Finish d3 -> d4 runs with /q stripped
      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await d3.workingPromises[0], { ok: true });

      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("third queued task"));
      });
      assert.ok(
        promptTexts[2].includes('"content":"third queued task"'),
        "d4 /q prefix must be stripped",
      );

      promptResolvers[2]({ stopReason: "end_turn" });
      assert.deepEqual(await d4.workingPromises[0], { ok: true });

      // Idle conversation receiving /queue still starts immediately and strips prefix
      const dIdle = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-qp",
        rootId: "root-qp",
        eventId: "e5",
        content: "/queue idle turn task",
      });
      await agentType.run!(dIdle.delivery);
      assert.ok(
        promptTexts[3].includes('"content":"idle turn task"'),
        "idle turn must also strip leading /queue prefix",
      );
      assert.equal(
        dIdle.steps.some((s) => s.tool === "Queued"),
        false,
        "idle turn must not emit Queued step",
      );
      promptResolvers[3]({ stopReason: "end_turn" });
      assert.deepEqual(await dIdle.workingPromises[0], { ok: true });
    } finally {
      await harness.dispose();
    }
  });

  it("resets activity step deduplication on steer so identical post-steer steps replace the Steering indicator", async () => {
    const plugin = await loadPlugin();
    const promptResolvers: Array<(val: unknown) => void> = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              promptResolvers.push(resolve);
            }),
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-st-dedup",
        rootId: "root-st-dedup",
        eventId: "e1",
        content: "Initial request",
      });
      await agentType.run!(d1.delivery);
      const peer = harness.spawns[0].peer;

      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Thinking before steer" },
      });
      assert.deepEqual(d1.steps, [{ tool: "thinking", target: undefined }]);

      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-st-dedup",
        rootId: "root-st-dedup",
        eventId: "e2",
        content: "Steer now",
      });
      await agentType.run!(d2.delivery);

      assert.deepEqual(d2.steps, [{ tool: "Steering", target: undefined }]);

      // Emitting the same "thinking" step after steering must NOT be suppressed by lastStepKey
      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Thinking after steer" },
      });
      assert.deepEqual(d2.steps, [
        { tool: "Steering", target: undefined },
        { tool: "thinking", target: undefined },
      ]);

      promptResolvers[0]({ stopReason: "end_turn" });
      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await d2.workingPromises[0], { ok: true });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
    } finally {
      await harness.dispose();
    }
  });

  it("recycles the warm ACP process on -32000 auth error, preserves bindings, and surfaces sign-in guidance", async () => {
    const plugin = await loadPlugin();
    let failAuth = false;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () => {
            if (failAuth) {
              throw new FakeRpcError(-32000, "token expired");
            }
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
      };

      // Turn 1 establishes a saved binding and warm front process
      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-auth",
        rootId: "root-auth",
        eventId: "e-auth-1",
        content: "Initial turn",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.equal(harness.spawns.length, 1);

      // Turn 2 hits -32000 auth expiry during session/prompt
      failAuth = true;
      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-auth",
        rootId: "root-auth",
        eventId: "e-auth-2",
        content: "Expired token turn",
      });
      await agentType.run!(d2.delivery);
      const res2 = (await d2.workingPromises[0]) as {
        ok: boolean;
        error?: string;
        signedOut?: boolean;
      };
      assert.equal(res2.ok, false);
      assert.equal(res2.signedOut, true, "failed -32000 turn must mark workingUntil signedOut: true");
      assert.match(res2.error ?? "", /Authentication required/i);
      assert.match(res2.error ?? "", /agy acp --login/);

      // Binding must remain preserved
      const storedAfterAuthErr = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(storedAfterAuthErr["chan-auth/root-auth"]?.sessionId, "fake-session-1");

      // After user signs in again, Turn 3 must spawn a fresh ACP process instead of reusing the stale one
      failAuth = false;
      const d3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-auth",
        rootId: "root-auth",
        eventId: "e-auth-3",
        content: "After re-login",
      });
      await agentType.run!(d3.delivery);
      assert.deepEqual(await d3.workingPromises[0], { ok: true });
      assert.equal(
        harness.spawns.length,
        2,
        "must spawn a fresh ACP process after -32000 recycled the previous warm process",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("commits the session binding when a final: true send triggers cancel, while explicit Stop still wins", async () => {
    const plugin = await loadPlugin();
    let resolvePrompt!: (val: unknown) => void;
    let promptStarted!: () => void;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              resolvePrompt = resolve;
              promptStarted();
            }),
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
      };

      const started1 = new Promise<void>((r) => {
        promptStarted = r;
      });
      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-final",
        rootId: "root-final-1",
        eventId: "e-final-1",
        content: "Post a final answer",
      });
      await agentType.run!(d1.delivery);
      await started1;

      const peer = harness.spawns[0].peer;
      const mcpUrl = harness.mcpServers[0].url;
      await harness.invokeMcp(mcpUrl, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "send",
          arguments: { text: "All done", final: true },
          _meta: { "agent-tool-call-request-id": "call-final-1" },
        },
      });

      // Completing the tool call triggers Buzz's own session/cancel
      peer.emitSessionUpdate("fake-session-1", {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-final-1",
        status: "completed",
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(
        peer.notifications.some((n) => n.method === "session/cancel"),
        "final: true send completion must send session/cancel",
      );

      resolvePrompt({ stopReason: "cancelled" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      const stored = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, StoredBinding>;
      assert.equal(
        stored["chan-final/root-final-1"]?.sessionId,
        "fake-session-1",
        "final-send cancel must still commit the conversation binding",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("reads fragmented multi-chunk ACP stdout lines in order, preserves split surrogate pairs, ignores malformed lines, and handles reentrant stdout writes", async () => {
    const { AcpClient } = await import("../src/acp-bridge.ts");
    const harness = createFakeBuzzContext({ homeDir: "/Users/alice" });

    try {
      const client = await AcpClient.spawn(harness.ctx.host, {
        sandbox: true,
        cwd: "/Users/alice/work",
      });
      await client.initialize();
      const session = await client.sessionNew({
        cwd: "/Users/alice/work",
        mcpServers: [],
      });

      const sendStdout = harness.spawns[0].options.onStdout!;
      const delivered: string[] = [];
      const mkUpdateLine = (text: string) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });

      const lastLine = mkUpdateLine("last🍋");
      const lastSplit = lastLine.indexOf("🍋") + 1; // split right inside the surrogate pair

      const unsub = client.subscribeSession(session.sessionId, (update) => {
        const content = update.content as { text?: string } | undefined;
        const text = content?.text ?? "";
        delivered.push(text);
        if (text === "next") {
          // Reentrant stdout arrival + callback error must not drop subsequent frames
          sendStdout(`${lastLine.slice(lastSplit)}\n`);
          throw new Error("listener boom");
        }
        if (text === "last🍋") {
          sendStdout(`${mkUpdateLine("nested")}\n`);
        }
      });

      const bigText = `${"a".repeat(64_000)}🍋\nend`;
      const bigLine = mkUpdateLine(bigText);
      const bigSplit = bigLine.indexOf("🍋") + 1;
      for (let i = 0; i < bigSplit; i += 211) {
        sendStdout(bigLine.slice(i, Math.min(i + 211, bigSplit)));
      }
      sendStdout(`${bigLine.slice(bigSplit)}\r`);
      sendStdout("");
      assert.deepEqual(delivered, []);

      sendStdout("\n  \ninvalid");
      sendStdout(
        ` json\nnull\n${mkUpdateLine("next")}\n${mkUpdateLine("middle")}\n${lastLine.slice(0, lastSplit)}`,
      );

      assert.deepEqual(delivered, [bigText, "next", "middle", "last🍋", "nested"]);
      unsub();
      await client.kill();
    } finally {
      await harness.dispose();
    }
  });

  it("steers the active turn immediately even when queued messages are waiting behind it, isolates queued context, and preserves FIFO order for queued turns", async () => {
    const plugin = await loadPlugin();
    const { stripQueuedMessagesFromTurnContext } = await import("../src/prompt.ts");

    // Unit check: partial removal preserves non-queued context messages; full removal drops empty block
    const partialPrompt = [
      "<thread-context>",
      JSON.stringify({
        note: "Messages not yet shown",
        total: 3,
        truncated: false,
        messages: [
          { id: "evt-other", content: "Earlier teammate context" },
          { id: "evt-q1", content: "/queue future task 1" },
          { id: "evt-q2", content: "/q future task 2" },
        ],
      }),
      "</thread-context>",
      "",
      "<context>",
      "Thread context included below. Use `read` if needed.",
      "</context>",
      "",
      "<buzz-event>",
      JSON.stringify({ id: "evt-steer", content: "Steer now" }),
      "</buzz-event>",
    ].join("\n");

    const partiallyStripped = stripQueuedMessagesFromTurnContext(
      partialPrompt,
      new Set(["evt-q1", "evt-q2"]),
    );
    assert.ok(partiallyStripped.includes("Earlier teammate context"));
    assert.equal(partiallyStripped.includes("evt-q1"), false);
    assert.equal(partiallyStripped.includes("evt-q2"), false);

    const fullyStripped = stripQueuedMessagesFromTurnContext(
      partialPrompt,
      new Set(["evt-other", "evt-q1", "evt-q2"]),
    );
    assert.equal(fullyStripped.includes("<thread-context>"), false);
    assert.equal(fullyStripped.includes("Thread context included below."), false);
    assert.ok(fullyStripped.includes('"content":"Steer now"'));

    // End-to-end check: steer active turn while queued messages wait (including a model-override queued item)
    const promptResolvers: Array<(val: unknown) => void> = [];
    const promptTexts: string[] = [];
    let cursorSeq = 1;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      harnessOverrides: {
        turnPrompt: async (delivery, conversation) => {
          const ev = delivery.trigger.type === "mention" ? delivery.trigger.event : undefined;
          const includeQueuedContext = ev?.id === "evt-steer-while-queued";
          const parts: string[] = [];
          if (includeQueuedContext) {
            parts.push(
              `<thread-context>\n${JSON.stringify({
                note: "Messages not yet shown",
                total: 4,
                truncated: false,
                messages: [
                  { id: "evt-q1", content: "/queue first queued task" },
                  { id: "evt-q2", content: "queued with different model" },
                ],
              })}\n</thread-context>`,
            );
          }
          parts.push(
            `<context>\nScope: thread\nChannel: ${conversation.channel}\n${includeQueuedContext ? "Thread context included below. " : ""}Use read.\n</context>`,
          );
          parts.push(
            `<buzz-event>\n${JSON.stringify({ id: ev?.id ?? "x", content: ev?.content ?? "" })}\n</buzz-event>`,
          );
          return {
            text: parts.join("\n\n"),
            cursor: `c-${cursorSeq++}`,
            restore: () => {},
          };
        },
      },
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params) => {
            const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
            promptTexts.push(blocks.map((b) => b.text ?? "").join(""));
            return new Promise((resolve) => {
              promptResolvers.push(resolve);
            });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
        effort: "high",
      };

      // Turn 1 starts active
      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-sq",
        rootId: "root-sq",
        eventId: "evt-1",
        content: "Initial work",
      });
      await agentType.run!(d1.delivery);
      assert.equal(promptResolvers.length, 1);

      // Queue #1 via /queue (same model)
      const dQ1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-sq",
        rootId: "root-sq",
        eventId: "evt-q1",
        content: "/queue first queued task",
      });
      await agentType.run!(dQ1.delivery);

      // Queue #2 with a different model override (must NOT hijack active turn's sticky model)
      const dQ2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-sq",
        rootId: "root-sq",
        eventId: "evt-q2",
        content: "queued with different model",
        model: "gemini-3.8-flash",
        effort: "low",
      });
      await agentType.run!(dQ2.delivery);

      assert.equal(promptResolvers.length, 1);
      assert.deepEqual(dQ1.steps, [{ tool: "Queued", target: "waiting for current turn" }]);
      assert.deepEqual(dQ2.steps, [{ tool: "Queued", target: "#2 in queue" }]);

      // Un-queued follow-up (empty picker) MUST steer active Turn 1 immediately!
      const dSteer = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-sq",
        rootId: "root-sq",
        eventId: "evt-steer-while-queued",
        content: "Please adjust active work now",
      });
      await agentType.run!(dSteer.delivery);

      assert.deepEqual(
        dSteer.acknowledgedCalls,
        [{ steering: true }],
        "un-queued follow-up must steer active turn even while messages are queued",
      );
      assert.equal(dSteer.acceptedCount, 1);
      assert.deepEqual(dSteer.steps, [{ tool: "Steering", target: undefined }]);
      assert.equal(d1.supersededCount, 1);
      assert.equal(promptResolvers.length, 2, "steer must dispatch concurrent session/prompt");

      // Queued messages must be stripped from the steer prompt's <thread-context>
      assert.ok(promptTexts[1].includes("Please adjust active work now"));
      assert.equal(
        promptTexts[1].includes("first queued task"),
        false,
        "queued message #1 must not leak into steer prompt context",
      );
      assert.equal(
        promptTexts[1].includes("queued with different model"),
        false,
        "queued message #2 must not leak into steer prompt context",
      );
      assert.equal(promptTexts[1].includes("<thread-context>"), false);

      // Queued items must remain waiting in FIFO order
      assert.equal(dQ1.acceptedCount, 0);
      assert.equal(dQ2.acceptedCount, 0);

      // Finish active turn (initial + steer) -> Queue #1 dequeues first, then Queue #2
      promptResolvers[0]({ stopReason: "end_turn" });
      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.deepEqual(await dSteer.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("first queued task"));
      });
      assert.equal(dQ1.acceptedCount, 1);
      assert.equal(dQ2.acceptedCount, 0);

      promptResolvers[2]({ stopReason: "end_turn" });
      assert.deepEqual(await dQ1.workingPromises[0], { ok: true });

      await peer.waitForRequest("session/prompt", (req) => {
        const blocks = req.params?.prompt as Array<{ text: string }> | undefined;
        return Boolean(blocks?.[0]?.text.includes("queued with different model"));
      });
      assert.equal(dQ2.acceptedCount, 1);

      promptResolvers[3]({ stopReason: "end_turn" });
      assert.deepEqual(await dQ2.workingPromises[0], { ok: true });
    } finally {
      await harness.dispose();
    }
  });
});
