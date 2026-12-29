import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
  createFakeStandaloneTurn,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

describe("Buzz 1.0.23 host & harness contract alignment", () => {
  it("registers host.onProcessLimit to evict only the longest-idle warm process, never working ones, and passes makeRoom only for mentions", async () => {
    const plugin = await loadPlugin();
    let releaseWorkingPrompt!: () => void;
    const workingPromptDone = new Promise<void>((resolve) => {
      releaseWorkingPrompt = resolve;
    });
    let promptCount = 0;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            promptCount += 1;
            const sid = String(params.sessionId);
            if (promptCount === 2) {
              await workingPromptDone;
            }
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Reply ${promptCount}` },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      assert.equal(harness.processLimitCallbacks.size, 1);
      const [stopIdle] = Array.from(harness.processLimitCallbacks);

      // Nothing idle yet
      assert.equal(await stopIdle(), false);

      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfgA: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/repo-a",
      };
      const cfgB: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/repo-b",
      };

      // Turn 1 (agent-1 mention): finishes and leaves process 0 warm & idle; passes makeRoom
      const d1 = createFakeDelivery<AntigravityConfig>(cfgA, {
        agent: createFakeAgentHandle({ key: "agent-1", pubkey: "pub-1" }),
        channelId: "chan-a",
        eventId: "e-a1",
        content: "First task",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.equal(harness.spawns.length, 1);
      assert.equal(harness.spawns[0].options.makeRoom?.signal, d1.delivery.signal);

      // Turn 2 (agent-2 mention): stays actively working on process 1
      const d2 = createFakeDelivery<AntigravityConfig>(cfgB, {
        agent: createFakeAgentHandle({ key: "agent-2", pubkey: "pub-2" }),
        channelId: "chan-b",
        eventId: "e-b1",
        content: "Second task",
      });
      await agentType.run!(d2.delivery);
      assert.equal(harness.spawns.length, 2);

      // Asking for room stops the idle process (process 0) and leaves working process 1 alive
      assert.equal(await stopIdle(), true);
      assert.equal(harness.spawns[0].peer.killed, true);
      assert.equal(harness.spawns[1].peer.killed, false);

      // Asking again while only process 1 is working returns false without killing it
      assert.equal(await stopIdle(), false);
      assert.equal(harness.spawns[1].peer.killed, false);

      releaseWorkingPrompt();
      assert.deepEqual(await d2.workingPromises[0], { ok: true });

      // Standalone turn omits makeRoom (background work)
      const standalone = createFakeStandaloneTurn(cfgA, "Run background watch");
      const standaloneRes = await agentType.runOnce!(standalone.turn);
      assert.deepEqual(standaloneRes, { ok: true });
      assert.equal(harness.spawns.length, 3);
      assert.equal(harness.spawns[2].options.makeRoom, undefined);

      await harness.dispose();
      assert.equal(harness.processLimitCallbacks.size, 0);
    } finally {
      releaseWorkingPrompt();
      await harness.dispose();
    }
  });

  it("opts in to workspaceAccess on harness.tools for conversation turns and omits it for standalone turns", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({ homeDir: "/Users/alice" });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "dm-1",
        eventId: "e-dm1",
        content: "List my workspaces",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.equal(harness.toolsOptionsCalls.length, 1);
      assert.equal(harness.toolsOptionsCalls[0]?.workspaceAccess, true);

      const standalone = createFakeStandaloneTurn(cfg, "Watch prompt");
      assert.deepEqual(await agentType.runOnce!(standalone.turn), { ok: true });
      assert.equal(harness.toolsOptionsCalls.length, 2);
      assert.equal(harness.toolsOptionsCalls[1]?.workspaceAccess, undefined);
    } finally {
      await harness.dispose();
    }
  });

  it("surfaces ACP max_tokens and max_turn_requests stop reasons as failures when no reply was posted, but succeeds if Buzz MCP already answered", async () => {
    const plugin = await loadPlugin();
    let call = 0;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": async () => {
            call += 1;
            if (call === 1) return { stopReason: "max_tokens" };
            if (call === 2) return { stopReason: "max_turn_requests" };
            if (call === 3) {
              // Simulate the agent posting a reply via Buzz MCP before hitting max_turn_requests
              const server = harness.mcpServers.at(-1)!;
              await harness.invokeMcp(server.url, {
                jsonrpc: "2.0",
                id: 99,
                method: "tools/call",
                params: {
                  name: "send",
                  arguments: { text: "Here is the final answer.", final: true },
                },
              });
              return { stopReason: "max_turn_requests" };
            }
            return { stopReason: "max_tokens" };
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
      };

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-lim",
        eventId: "e-lim-1",
        content: "Write a huge doc",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], {
        ok: false,
        error: "Antigravity stopped after reaching its output token limit",
        limitStop: true,
      });

      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-lim",
        eventId: "e-lim-2",
        content: "Keep looping",
      });
      await agentType.run!(d2.delivery);
      assert.deepEqual(await d2.workingPromises[0], {
        ok: false,
        error: "Antigravity stopped after reaching its turn limit",
        limitStop: true,
      });

      const d3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-lim",
        eventId: "e-lim-3",
        content: "Answer then hit turn limit",
      });
      await agentType.run!(d3.delivery);
      assert.deepEqual(await d3.workingPromises[0], { ok: true });

      const standalone = createFakeStandaloneTurn(cfg, "Watch hitting max_tokens");
      const standaloneRes = await agentType.runOnce!(standalone.turn);
      assert.deepEqual(standaloneRes, {
        ok: false,
        error: "Antigravity stopped after reaching its output token limit",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("feature-detects turnFolderFallback, falls back to verified workspace without clobbering the original binding, and disables steering when opted in", async () => {
    const plugin = await loadPlugin();

    // Older host without resolveConversationFolder / probeDirectory omits turnFolderFallback
    const olderHost = createFakeBuzzContext({
      homeDir: "/Users/alice",
      capabilities: {
        probeDirectory: false,
        resolveConversationFolder: false,
      },
    });
    try {
      await plugin.apply(olderHost.ctx);
      const olderType = olderHost.getRegisteredType<AntigravityConfig>("antigravity");
      assert.equal(olderType.turnFolderFallback, undefined);
    } finally {
      await olderHost.dispose();
    }

    // Buzz 1.0.23 host with both probeDirectory and resolveConversationFolder
    let fallbackActive = false;
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let promptNum = 0;
    const sessionNewCwds: string[] = [];
    const sessionResumeIds: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/main-repo", "/Users/alice/worktree-1"],
      capabilities: {
        probeDirectory: true,
        resolveConversationFolder: true,
      },
      harnessOverrides: {
        resolveConversationFolder: async (_delivery, _conversation, opts) => {
          if (!fallbackActive) return undefined;
          if (!opts.assigned) return {};
          const assignedFound = await opts.probe(opts.assigned);
          if (assignedFound) {
            return { folder: { cwd: assignedFound, home: opts.workspace } };
          }
          const workspaceFound = await opts.probe(opts.workspace);
          if (!workspaceFound) {
            const err = new Error("Fallback workspace unavailable") as Error & { code: string };
            err.code = "fallback-workspace-unavailable";
            throw err;
          }
          return { folder: { cwd: workspaceFound, fallback: true } };
        },
      },
      onSpawn: () => ({
        handlers: {
          "session/new": (params) => {
            sessionNewCwds.push(String(params.cwd));
            return { sessionId: `sid-${sessionNewCwds.length}` };
          },
          "session/resume": (params) => {
            sessionResumeIds.push(String(params.sessionId));
            return { sessionId: String(params.sessionId) };
          },
          "session/prompt": async (params, _req, peer) => {
            promptNum += 1;
            const sid = String(params.sessionId);
            if (promptNum === 3) {
              await firstTurnGate;
            }
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Done ${promptNum}` },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.equal(agentType.turnFolderFallback, true);

      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/main-repo",
        scope: "thread",
      };

      // Assign worktree folder and establish original session binding
      await harness.ctx.agents.assignConversationFolder!(
        "agent-1",
        { channelId: "chan-wt", root: "root-wt" },
        "/Users/alice/worktree-1",
      );

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-wt",
        rootId: "root-wt",
        eventId: "e-wt-1",
        content: "Work in worktree",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });
      assert.deepEqual(sessionNewCwds, ["/Users/alice/worktree-1"]);

      // Now simulate worktree deleted and a fallback-opted-in mention arriving
      fallbackActive = true;
      harness.ctx.host.probeDirectory = async (p) => {
        if (p === "/Users/alice/worktree-1") return null;
        if (p === "~/main-repo" || p === "/Users/alice/main-repo") {
          return "/Users/alice/main-repo";
        }
        return null;
      };

      const d2 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-wt",
        rootId: "root-wt",
        eventId: "e-wt-2",
        content: "Collect summary after worktree cleanup",
      });
      await agentType.run!(d2.delivery);
      assert.deepEqual(await d2.workingPromises[0], { ok: true });
      // Started a fresh session in fallback workspace without resuming sid-1
      assert.deepEqual(sessionNewCwds, ["/Users/alice/worktree-1", "/Users/alice/main-repo"]);
      assert.equal(sessionResumeIds.length, 0);

      // Restore the worktree and send an ordinary mention: original sid-1 binding is still intact!
      fallbackActive = false;
      const d3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-wt",
        rootId: "root-wt",
        eventId: "e-wt-3",
        content: "Back in worktree",
      });
      await agentType.run!(d3.delivery);
      // While d3 is actively working, an opted-in message without an assigned folder (returning {}) must queue, not steer
      fallbackActive = true;
      const d4 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-wt",
        rootId: "root-wt",
        eventId: "e-wt-4",
        content: "Opted-in follow-up must queue",
      });
      harness.ctx.host.probeDirectory = async (p) => {
        if (p === "/Users/alice/worktree-1") return "/Users/alice/worktree-1";
        return "/Users/alice/main-repo";
      };
      await agentType.run!(d4.delivery);
      assert.equal(d4.acknowledgedCalls.length, 1);
      assert.equal(d4.acknowledgedCalls[0]?.steering, undefined);
      assert.ok(d4.steps.some((s) => s.tool === "Queued"));

      releaseFirstTurn();
      assert.deepEqual(await d3.workingPromises[0], { ok: true });
      assert.deepEqual(await d4.workingPromises[0], { ok: true });
      assert.ok(sessionResumeIds.includes("sid-1"));
    } finally {
      releaseFirstTurn();
      await harness.dispose();
    }
  });
});
