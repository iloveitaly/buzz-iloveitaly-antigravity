import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionPlace, SessionState } from "@buzz/author";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgent,
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
  createFakeStandaloneTurn,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

const SESSIONS_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";

describe("Session controls (Stop, New, Compact) & ephemeral runOnce Turns", () => {
  it("reports per-place sessionControls state, configured scope, and notifies subscribe listeners on transitions", async () => {
    const plugin = await loadPlugin();

    let releasePrompt!: () => void;
    let promptStarted!: () => void;
    const promptStartedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (_params, _req, peer) => {
            promptStarted();
            await new Promise<void>((resolve) => {
              releasePrompt = resolve;
            });
            peer.emitSessionUpdate("fake-session-1", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    const webHarness = createFakeBuzzContext({ desktop: false });
    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.ok(agentType.sessionControls, "agentType must register sessionControls");
      const controls = agentType.sessionControls;

      const threadAgent = createFakeAgent<AntigravityConfig>({
        ...agentType.defaults().config,
        scope: "thread",
      });
      const channelAgent = createFakeAgent<AntigravityConfig>(
        {
          ...agentType.defaults().config,
          scope: "channel",
        },
        { key: "agent-channel" },
      );
      const protectedAgent = createFakeAgent(agentType.defaults().config, {
        key: "agent-protected",
        protection: { mode: "native" },
      });

      assert.equal(controls.scope(threadAgent), "thread");
      assert.equal(controls.scope(channelAgent), "channel");

      const place: SessionPlace = { channelId: "chan-1", root: "evt-1" };
      const otherPlace: SessionPlace = { channelId: "chan-1", root: "evt-other" };

      assert.equal(controls.state(threadAgent, place), "idle");
      assert.equal(controls.state(protectedAgent, place), "unavailable");
      assert.equal(
        controls.state(threadAgent, { channelId: "chan-1", community: true }),
        "unavailable",
      );

      const observedStates: SessionState[] = [];
      const unsubscribe = controls.subscribe(() => {
        observedStates.push(controls.state(threadAgent, place));
      });

      const tracker = createFakeDelivery(threadAgent.config, {
        channelId: "chan-1",
        eventId: "evt-1",
        content: "Work on task",
      });

      await agentType.run!(tracker.delivery);
      await promptStartedPromise;

      assert.equal(controls.state(threadAgent, place), "active");
      assert.equal(controls.state(threadAgent, otherPlace), "idle");
      assert.ok(observedStates.includes("active"));

      releasePrompt();
      const outcome = await tracker.workingPromises[0];
      assert.deepEqual(outcome, { ok: true });

      assert.equal(controls.state(threadAgent, place), "idle");
      assert.equal(observedStates[observedStates.length - 1], "idle");

      const countBeforeUnsub = observedStates.length;
      unsubscribe();

      await plugin.apply(webHarness.ctx);
      const webType = webHarness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.ok(webType.sessionControls);
      assert.equal(webType.sessionControls.state(threadAgent, place), "unavailable");

      assert.equal(observedStates.length, countBeforeUnsub);
    } finally {
      await webHarness.dispose();
      await harness.dispose();
    }
  });

  it("handles sessionControls 'interrupt' by sending ACP session/cancel, settling stopped, and tearing down session + MCP", async () => {
    const plugin = await loadPlugin();

    let promptResolve!: (value: { stopReason: string }) => void;
    let promptStarted!: () => void;
    const promptStartedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async () => {
            promptStarted();
            return await new Promise<{ stopReason: string }>((resolve) => {
              promptResolve = resolve;
            });
          },
        },
        notificationHandlers: {
          "session/cancel": () => {
            promptResolve({ stopReason: "cancelled" });
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const controls = agentType.sessionControls!;

      const channelAgent = createFakeAgent<AntigravityConfig>({
        ...agentType.defaults().config,
        scope: "channel",
      });

      const tracker = createFakeDelivery(channelAgent.config, {
        channelId: "chan-stop",
        eventId: "evt-stop-1",
        content: "Run long build",
      });

      await agentType.run!(tracker.delivery);
      await promptStartedPromise;

      const placeWithRoot: SessionPlace = { channelId: "chan-stop", root: "evt-stop-1" };
      assert.equal(controls.state(channelAgent, placeWithRoot), "active");

      await controls.run(channelAgent, placeWithRoot, "interrupt");

      const outcome = await tracker.workingPromises[0];
      assert.deepEqual(outcome, { ok: true, stopped: true });
      assert.equal(controls.state(channelAgent, placeWithRoot), "idle");
      assert.equal(harness.replies.length, 0, "stopped Turn must not post fallback reply");

      const peer = harness.spawns[0].peer;
      assert.ok(
        peer.notifications.some(
          (n) => n.method === "session/cancel" && n.params?.sessionId === "fake-session-1",
        ),
        "expected ACP session/cancel for active session",
      );
      assert.ok(
        peer.requests.some(
          (r) => r.method === "session/close" && r.params?.sessionId === "fake-session-1",
        ),
        "expected session/close on teardown",
      );
      assert.equal(harness.mcpServers[0].closed, true, "expected MCP server closed on teardown");

      await controls.run(channelAgent, placeWithRoot, "interrupt");
    } finally {
      await harness.dispose();
    }
  });

  it("handles sessionControls 'new' by clearing only that place's Conversation Binding (wrapped in reset) without touching disk history", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const controls = agentType.sessionControls!;

      const agent = createFakeAgent<AntigravityConfig>({
        ...agentType.defaults().config,
        scope: "thread",
      });

      const t1 = createFakeDelivery(agent.config, {
        channelId: "chan-1",
        eventId: "root-1",
        content: "First thread turn",
      });
      await agentType.run!(t1.delivery);
      assert.deepEqual(await t1.workingPromises[0], { ok: true });

      const t2 = createFakeDelivery(agent.config, {
        channelId: "chan-1",
        eventId: "root-2",
        content: "Second thread turn",
      });
      await agentType.run!(t2.delivery);
      assert.deepEqual(await t2.workingPromises[0], { ok: true });

      const storageKey = `${SESSIONS_PREFIX}${agent.key}`;
      const savedBefore = JSON.parse(harness.storageData.get(storageKey) ?? "{}") as Record<
        string,
        unknown
      >;
      assert.ok(savedBefore["chan-1/root-1"], "expected binding for root-1");
      assert.ok(savedBefore["chan-1/root-2"], "expected binding for root-2");

      let notifications = 0;
      const unsub = controls.subscribe(() => {
        notifications += 1;
      });

      const resetEvents: string[] = [];
      await controls.run(
        agent,
        { channelId: "chan-1", root: "root-1" },
        "new",
        async (change) => {
          resetEvents.push("before-change");
          const mid = JSON.parse(harness.storageData.get(storageKey) ?? "{}") as Record<
            string,
            unknown
          >;
          assert.ok(mid["chan-1/root-1"], "binding must not be deleted before reset invokes change()");
          await change();
          resetEvents.push("after-change");
        },
      );

      assert.deepEqual(resetEvents, ["before-change", "after-change"]);
      assert.ok(notifications >= 1, "expected subscribe notification on 'new'");

      const savedAfter = JSON.parse(harness.storageData.get(storageKey) ?? "{}") as Record<
        string,
        unknown
      >;
      assert.equal(savedAfter["chan-1/root-1"], undefined, "root-1 binding must be cleared");
      assert.ok(savedAfter["chan-1/root-2"], "root-2 binding must stay intact");

      const peer = harness.spawns[0].peer;
      const resumeCountBefore = peer.requests.filter((r) => r.method === "session/resume").length;
      const newCountBefore = peer.requests.filter((r) => r.method === "session/new").length;

      const t1Fresh = createFakeDelivery(agent.config, {
        channelId: "chan-1",
        eventId: "evt-1-b",
        rootId: "root-1",
        content: "Start over please",
      });
      await agentType.run!(t1Fresh.delivery);
      assert.deepEqual(await t1Fresh.workingPromises[0], { ok: true });

      const resumeCountAfter = peer.requests.filter((r) => r.method === "session/resume").length;
      const newCountAfter = peer.requests.filter((r) => r.method === "session/new").length;
      assert.equal(resumeCountAfter, resumeCountBefore, "must NOT resume cleared session");
      assert.equal(newCountAfter, newCountBefore + 1, "must start fresh session/new");

      const lastPrompt = peer.requests.filter((r) => r.method === "session/prompt").at(-1);
      const promptBlocks = lastPrompt?.params?.prompt as Array<{ text?: string }>;
      assert.equal(promptBlocks?.[0]?.text, "Start over please");

      await controls.run(agent, { channelId: "chan-1", root: "root-1" }, "new");
      await controls.run(agent, { channelId: "chan-1", root: "never-bound" }, "new");

      unsub();
    } finally {
      await harness.dispose();
    }
  });

  it("handles sessionControls 'compact' by reopening bound session, reporting 'compacting', sending '/compact', and closing in finally", async () => {
    const plugin = await loadPlugin();

    let compactStarted!: () => void;
    const compactStartedPromise = new Promise<void>((resolve) => {
      compactStarted = resolve;
    });
    let releaseCompact!: () => void;

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const blocks = params.prompt as Array<{ text?: string }>;
            const text = blocks?.[0]?.text ?? "";
            if (text === "/compact") {
              compactStarted();
              await new Promise<void>((resolve) => {
                releaseCompact = resolve;
              });
              peer.emitSessionUpdate(String(params.sessionId), {
                sessionUpdate: "usage_update",
                used: 1200,
                size: 1048576,
              });
              return { stopReason: "end_turn" };
            }
            peer.emitSessionUpdate(String(params.sessionId), {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Turn reply" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const controls = agentType.sessionControls!;

      const agent = createFakeAgent<AntigravityConfig>({
        ...agentType.defaults().config,
        scope: "thread",
      });
      const place: SessionPlace = { channelId: "chan-compact", root: "root-c1" };

      await assert.rejects(
        () => controls.run(agent, place, "compact"),
        /no .*session/i,
      );
      assert.equal(harness.spawns.length, 0, "must not spawn agy when no binding exists");
      assert.equal(controls.state(agent, place), "idle");

      const protectedAgent = createFakeAgent<AntigravityConfig>(agent.config, {
        key: "agent-prot",
        protection: { mode: "native" },
      });
      await assert.rejects(
        () => controls.run(protectedAgent, place, "compact"),
        /protected/i,
      );

      const t1 = createFakeDelivery(agent.config, {
        channelId: "chan-compact",
        eventId: "root-c1",
        content: "Build context",
      });
      await agentType.run!(t1.delivery);
      assert.deepEqual(await t1.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      const closeCountBefore = peer.requests.filter((r) => r.method === "session/close").length;

      const observed: SessionState[] = [];
      const unsub = controls.subscribe(() => {
        observed.push(controls.state(agent, place));
      });

      const compactPromise = controls.run(agent, place, "compact");
      await compactStartedPromise;

      assert.equal(controls.state(agent, place), "compacting");
      assert.ok(observed.includes("compacting"));

      await assert.rejects(
        () => controls.run(agent, place, "compact"),
        /already compacting/i,
      );

      releaseCompact();
      await compactPromise;

      assert.equal(controls.state(agent, place), "idle");
      assert.equal(observed[observed.length - 1], "idle");
      unsub();

      const resumeReqs = peer.requests.filter((r) => r.method === "session/resume");
      assert.equal(resumeReqs.length, 1);
      assert.equal(resumeReqs[0].params?.sessionId, "fake-session-1");

      const compactPromptReqs = peer.requests.filter((r) => {
        if (r.method !== "session/prompt") return false;
        const blocks = r.params?.prompt as Array<{ text?: string }>;
        return blocks?.[0]?.text === "/compact";
      });
      assert.equal(compactPromptReqs.length, 1);
      assert.equal(compactPromptReqs[0].params?.sessionId, "fake-session-1");

      const closeCountAfter = peer.requests.filter((r) => r.method === "session/close").length;
      assert.equal(closeCountAfter, closeCountBefore + 1, "compact must close session in finally");

      const t2 = createFakeDelivery(agent.config, {
        channelId: "chan-compact",
        eventId: "evt-c2",
        rootId: "root-c1",
        content: "Continue after compact",
      });
      await agentType.run!(t2.delivery);
      assert.deepEqual(await t2.workingPromises[0], { ok: true });
      assert.equal(
        peer.requests.filter((r) => r.method === "session/resume").length,
        2,
        "Turn 2 should still resume the compacted session",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("rejects compact when a Turn is active, falls back to session/load when resume is unsupported, and cleans up on compact errors", async () => {
    const plugin = await loadPlugin();

    {
      let releaseTurn!: () => void;
      let turnStarted!: () => void;
      const turnStartedPromise = new Promise<void>((resolve) => {
        turnStarted = resolve;
      });
      const harness = createFakeBuzzContext({
        initialStorage: {
          [`${SESSIONS_PREFIX}agent-1`]: JSON.stringify({
            "chan-a/root-a": {
              sessionId: "existing-session",
              workspace: "/Users/test/.buzz",
              cursor: "c1",
              updatedAt: 1000,
            },
          }),
        },
        onSpawn: () => ({
          knownSessions: ["existing-session"],
          handlers: {
            "session/prompt": async () => {
              turnStarted();
              await new Promise<void>((resolve) => {
                releaseTurn = resolve;
              });
              return { stopReason: "end_turn" };
            },
          },
        }),
      });
      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const controls = agentType.sessionControls!;
        const agent = createFakeAgent<AntigravityConfig>(agentType.defaults().config);
        const place: SessionPlace = { channelId: "chan-a", root: "root-a" };

        const tracker = createFakeDelivery(agent.config, {
          channelId: "chan-a",
          eventId: "evt-a2",
          rootId: "root-a",
          content: "Busy work",
        });
        await agentType.run!(tracker.delivery);
        await turnStartedPromise;

        await assert.rejects(
          () => controls.run(agent, place, "compact"),
          /turn.*running|active/i,
        );
        assert.equal(controls.state(agent, place), "active");

        releaseTurn();
        await tracker.workingPromises[0];
      } finally {
        await harness.dispose();
      }
    }

    {
      const harness = createFakeBuzzContext({
        initialStorage: {
          [`${SESSIONS_PREFIX}agent-1`]: JSON.stringify({
            "chan-b/root-b": {
              sessionId: "sess-load-only",
              workspace: "/Users/test/.buzz",
              cursor: "c1",
              updatedAt: 1000,
            },
          }),
        },
        onSpawn: () => ({
          knownSessions: ["sess-load-only"],
          autoInitializeCapabilities: {
            sessionCapabilities: { close: {}, load: {} },
          },
          handlers: {
            "session/prompt": async () => {
              throw { code: -32603, message: "Context too small to compact" };
            },
          },
        }),
      });
      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const controls = agentType.sessionControls!;
        const agent = createFakeAgent<AntigravityConfig>(agentType.defaults().config);
        const place: SessionPlace = { channelId: "chan-b", root: "root-b" };

        await assert.rejects(
          () => controls.run(agent, place, "compact"),
          /Context too small to compact/i,
        );

        assert.equal(controls.state(agent, place), "idle");
        const peer = harness.spawns[0].peer;
        assert.ok(
          peer.requests.some(
            (r) => r.method === "session/load" && r.params?.sessionId === "sess-load-only",
          ),
          "expected fallback to session/load",
        );
        assert.ok(
          peer.requests.some(
            (r) => r.method === "session/close" && r.params?.sessionId === "sess-load-only",
          ),
          "expected session/close in finally even when /compact fails",
        );
      } finally {
        await harness.dispose();
      }
    }

    {
      const harness = createFakeBuzzContext({
        initialStorage: {
          [`${SESSIONS_PREFIX}agent-1`]: JSON.stringify({
            "chan-c/root-c": {
              sessionId: "missing-session",
              workspace: "/Users/test/.buzz",
              cursor: "c1",
              updatedAt: 1000,
            },
          }),
        },
      });
      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const controls = agentType.sessionControls!;
        const agent = createFakeAgent<AntigravityConfig>(agentType.defaults().config);
        const place: SessionPlace = { channelId: "chan-c", root: "root-c" };

        await assert.rejects(
          () => controls.run(agent, place, "compact"),
          /reopen|expired|removed|session/i,
        );
        assert.equal(controls.state(agent, place), "idle");
      } finally {
        await harness.dispose();
      }
    }
  });

  it("runOnce rejects protected agents & non-desktop hosts and exits cleanly without spawning when aborted or prompt is empty", async () => {
    const plugin = await loadPlugin();

    const harness = createFakeBuzzContext();
    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.ok(agentType.runOnce, "agentType must register runOnce");

      let promptCalled = 0;
      const protDelivery = createFakeDelivery(agentType.defaults().config, {
        agent: createFakeAgentHandle({ protection: { mode: "native" } }),
        trigger: { type: "watch", id: "w-prot" },
      });
      const protRes = await agentType.runOnce({
        delivery: protDelivery.delivery,
        key: "watch-prot",
        signal: protDelivery.abortController.signal,
        prompt: async () => {
          promptCalled += 1;
          return "Check alerts";
        },
      });
      assert.equal(protRes.ok, false);
      assert.match(protRes.error ?? "", /protected/i);
      assert.equal(promptCalled, 0);
      assert.equal(harness.spawns.length, 0);
      assert.equal(harness.mcpServers.length, 0);

      const preAbort = createFakeStandaloneTurn(agentType.defaults().config, "Check alerts", {
        prompt: async () => {
          promptCalled += 1;
          return "Check alerts";
        },
      });
      preAbort.abortController.abort();
      const preAbortRes = await agentType.runOnce(preAbort.turn);
      assert.deepEqual(preAbortRes, { ok: true });
      assert.equal(promptCalled, 0, "must not call turn.prompt() if already aborted");
      assert.equal(harness.spawns.length, 0);
      assert.equal(harness.mcpServers.length, 0);

      const midAbortController = new AbortController();
      const midAbort = createFakeStandaloneTurn(agentType.defaults().config, undefined, {
        signal: midAbortController.signal,
        prompt: async () => {
          midAbortController.abort();
          return "Arrived too late";
        },
      });
      const midAbortRes = await agentType.runOnce(midAbort.turn);
      assert.deepEqual(midAbortRes, { ok: true });
      assert.equal(harness.spawns.length, 0);
      assert.equal(harness.mcpServers.length, 0);

      const emptyUndefined = createFakeStandaloneTurn(agentType.defaults().config, undefined);
      assert.deepEqual(await agentType.runOnce(emptyUndefined.turn), { ok: true });

      const emptyWhitespace = createFakeStandaloneTurn(agentType.defaults().config, "   \n\t ");
      assert.deepEqual(await agentType.runOnce(emptyWhitespace.turn), { ok: true });

      assert.equal(harness.spawns.length, 0);
      assert.equal(harness.mcpServers.length, 0);
    } finally {
      await harness.dispose();
    }

    const webHarness = createFakeBuzzContext({ desktop: false });
    try {
      await plugin.apply(webHarness.ctx);
      const webType = webHarness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.ok(webType.runOnce);
      const turn = createFakeStandaloneTurn(webType.defaults().config, "Check status");
      const webRes = await webType.runOnce(turn.turn);
      assert.equal(webRes.ok, false);
      assert.match(webRes.error ?? "", /desktop/i);
    } finally {
      await webHarness.dispose();
    }
  });

  it("runOnce executes an ephemeral session/new with standalonePrompt, Buzz MCP, model/effort/auto, cleans up in finally, handles mid-turn abort, and never mutates Conversation Bindings", async () => {
    const plugin = await loadPlugin();

    const bindingKey = `${SESSIONS_PREFIX}agent-1`;
    const initialBindingsJson = JSON.stringify({
      "chan-1/root-1": {
        sessionId: "conversational-session-1",
        workspace: "/Users/test/.buzz",
        cursor: "cursor-saved",
        updatedAt: 5000,
        channelId: "chan-1",
        root: "root-1",
      },
    });

    {
      let mcpToolInvoked = false;
      const harness = createFakeBuzzContext({
        initialStorage: { [bindingKey]: initialBindingsJson },
        onSpawn: () => ({
          handlers: {
            "session/prompt": async (_params, _req, peer) => {
              const newReq = peer.requests.find((r) => r.method === "session/new");
              const servers = newReq?.params?.mcpServers as Array<{ url: string }>;
              const res = await harness.invokeMcp(servers[0].url, {
                jsonrpc: "2.0",
                id: 99,
                method: "tools/call",
                params: { name: "read", arguments: { channel: "chan-1" } },
              });
              assert.ok(res);
              mcpToolInvoked = true;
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
          model: "gemini-3.8-flash",
          effort: "low",
        };
        const { turn } = createFakeStandaloneTurn(cfg, "Check CI status");
        const res = await agentType.runOnce!(turn);

        assert.deepEqual(res, { ok: true });
        assert.equal(mcpToolInvoked, true, "expected Buzz MCP server to serve tools during runOnce");

        const peer = harness.spawns[0].peer;
        assert.equal(
          peer.requests.filter((r) => r.method === "session/resume").length,
          0,
          "runOnce must never call session/resume",
        );
        assert.equal(
          peer.requests.filter((r) => r.method === "session/new").length,
          1,
          "runOnce must open an ephemeral session/new",
        );

        const configCalls = peer.requests
          .filter((r) => r.method === "session/set_config_option")
          .map((r) => [r.params?.configId, r.params?.value]);
        assert.deepEqual(configCalls, [
          ["mode", "auto"],
          ["model", "gemini-3.8-flash"],
          ["thought_level", "low"],
        ]);

        const promptReq = peer.requests.find((r) => r.method === "session/prompt");
        const blocks = promptReq?.params?.prompt as Array<{ text?: string }>;
        assert.match(blocks?.[0]?.text ?? "", /Scope: standalone/);
        assert.match(blocks?.[0]?.text ?? "", /Check CI status/);

        assert.equal(
          peer.requests.filter((r) => r.method === "session/close").length,
          1,
        );
        assert.equal(harness.mcpServers.length, 1);
        assert.equal(harness.mcpServers[0].closed, true);

        assert.equal(harness.storageData.get(bindingKey), initialBindingsJson);
      } finally {
        await harness.dispose();
      }
    }

    {
      let resolvePrompt!: (v: { stopReason: string }) => void;
      let promptStarted!: () => void;
      const promptStartedPromise = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });

      const harness = createFakeBuzzContext({
        initialStorage: { [bindingKey]: initialBindingsJson },
        onSpawn: () => ({
          handlers: {
            "session/prompt": async () => {
              promptStarted();
              return await new Promise<{ stopReason: string }>((resolve) => {
                resolvePrompt = resolve;
              });
            },
          },
          notificationHandlers: {
            "session/cancel": () => {
              resolvePrompt({ stopReason: "cancelled" });
            },
          },
        }),
      });

      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const { turn, abortController } = createFakeStandaloneTurn(
          agentType.defaults().config,
          "Long background check",
        );

        const resultPromise = agentType.runOnce!(turn);
        await promptStartedPromise;
        abortController.abort();

        const res = await resultPromise;
        assert.deepEqual(res, { ok: true });

        const peer = harness.spawns[0].peer;
        assert.ok(
          peer.notifications.some(
            (n) => n.method === "session/cancel" && n.params?.sessionId === "fake-session-1",
          ),
          "expected session/cancel when turn.signal aborts mid-turn",
        );
        assert.equal(
          peer.requests.filter((r) => r.method === "session/close").length,
          1,
        );
        assert.equal(harness.mcpServers[0].closed, true);
        assert.equal(harness.storageData.get(bindingKey), initialBindingsJson);
      } finally {
        await harness.dispose();
      }
    }

    {
      const harness = createFakeBuzzContext({
        initialStorage: { [bindingKey]: initialBindingsJson },
        onSpawn: () => ({
          handlers: {
            "session/prompt": async () => {
              throw { code: -32603, message: "Upstream model failure" };
            },
          },
        }),
      });

      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const { turn } = createFakeStandaloneTurn(
          agentType.defaults().config,
          "Trigger failure",
        );

        const res = await agentType.runOnce!(turn);
        assert.equal(res.ok, false);
        assert.match(res.error ?? "", /Upstream model failure/);

        const peer = harness.spawns[0].peer;
        assert.equal(
          peer.requests.filter((r) => r.method === "session/close").length,
          1,
        );
        assert.equal(harness.mcpServers[0].closed, true);
        assert.equal(harness.storageData.get(bindingKey), initialBindingsJson);
      } finally {
        await harness.dispose();
      }
    }
  });

  it("runOnce ignores TimeoutError aborts on delivery.signal when turn.signal stays open, and still cancels on turn.signal abort", async () => {
    const plugin = await loadPlugin();

    {
      let resolvePrompt!: (v: { stopReason: string }) => void;
      let promptStarted!: () => void;
      const promptStartedPromise = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });

      const harness = createFakeBuzzContext({
        onSpawn: () => ({
          handlers: {
            "session/prompt": async () => {
              promptStarted();
              return await new Promise<{ stopReason: string }>((resolve) => {
                resolvePrompt = resolve;
              });
            },
          },
          notificationHandlers: {
            "session/cancel": () => {
              resolvePrompt({ stopReason: "cancelled" });
            },
          },
        }),
      });

      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const cfg = agentType.defaults().config;
        const deliveryAbort = new AbortController();
        const turnAbort = new AbortController();
        const tracked = createFakeDelivery(cfg, { signal: deliveryAbort.signal });
        const { turn } = createFakeStandaloneTurn(cfg, "Standalone work", {
          delivery: tracked.delivery,
          signal: turnAbort.signal,
        });

        const resultPromise = agentType.runOnce!(turn);
        await promptStartedPromise;

        deliveryAbort.abort(new DOMException("The operation timed out.", "TimeoutError"));
        await new Promise((r) => setTimeout(r, 15));

        const peer = harness.spawns[0].peer;
        assert.equal(
          peer.notifications.filter((n) => n.method === "session/cancel").length,
          0,
          "TimeoutError on delivery.signal must not cancel runOnce",
        );

        resolvePrompt({ stopReason: "end_turn" });
        assert.deepEqual(await resultPromise, { ok: true });
      } finally {
        await harness.dispose();
      }
    }

    {
      let resolvePrompt!: (v: { stopReason: string }) => void;
      let promptStarted!: () => void;
      const promptStartedPromise = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });

      const harness = createFakeBuzzContext({
        onSpawn: () => ({
          handlers: {
            "session/prompt": async () => {
              promptStarted();
              return await new Promise<{ stopReason: string }>((resolve) => {
                resolvePrompt = resolve;
              });
            },
          },
          notificationHandlers: {
            "session/cancel": () => {
              resolvePrompt({ stopReason: "cancelled" });
            },
          },
        }),
      });

      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const cfg = agentType.defaults().config;
        const deliveryAbort = new AbortController();
        const turnAbort = new AbortController();
        const tracked = createFakeDelivery(cfg, { signal: deliveryAbort.signal });
        const { turn } = createFakeStandaloneTurn(cfg, "Standalone turn cancel", {
          delivery: tracked.delivery,
          signal: turnAbort.signal,
        });

        const resultPromise = agentType.runOnce!(turn);
        await promptStartedPromise;

        turnAbort.abort();
        assert.deepEqual(await resultPromise, { ok: true });

        const peer = harness.spawns[0].peer;
        assert.ok(
          peer.notifications.some((n) => n.method === "session/cancel"),
          "aborting turn.signal must still send session/cancel",
        );
      } finally {
        await harness.dispose();
      }
    }
  });

  it("compacts with sticky binding model/effort, provider defaults, route:* stripping, and assigned conversationFolder, and supports Delivery.route + contextTokens in runOnce", async () => {
    const plugin = await loadPlugin();
    const prompts: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/.buzz", "/work/compact-repo"],
      initialStorage: {
        "com.iloveitaly.antigravity.provider-defaults.v1": JSON.stringify({
          version: 1,
          model: "gemini-4-neon",
          effort: "medium",
        }),
        [`${SESSIONS_PREFIX}agent-compact-1`]: JSON.stringify({
          "chan-compact/root-c1": {
            sessionId: "sess-compact-sticky",
            workspace: "/work/compact-repo",
            cursor: "cur-1",
            updatedAt: 1000,
            channelId: "chan-compact",
            root: "root-c1",
            model: "gemini-3.8-flash",
            effort: "low",
          },
        }),
      },
      onSpawn: () => ({
        knownSessions: ["sess-compact-sticky"],
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            const blocks = params.prompt as Array<{ type: string; text?: string }>;
            prompts.push(blocks.map((b) => b.text ?? "").join(""));
            if (blocks.some((b) => (b.text ?? "").includes("Standalone"))) {
              peer.emitSessionUpdate(sessionId, {
                sessionUpdate: "usage_update",
                used: 9_800,
                size: 200_000,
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

      await harness.ctx.agents.assignConversationFolder!(
        "agent-compact-1",
        { channelId: "chan-compact", root: "root-c1" },
        "/work/compact-repo",
      );

      const agent = createFakeAgent(
        {
          ...agentType.defaults().config,
          model: "route:balanced",
          effort: "",
          workspace: "~/.buzz",
        },
        { key: "agent-compact-1" },
      );

      await agentType.sessionControls!.run(
        agent,
        { channelId: "chan-compact", root: "root-c1" },
        "compact",
      );

      assert.equal(harness.spawns[0].options.cwd, "/work/compact-repo");
      assert.deepEqual(harness.spawns[0].options.args, [
        "--add-dir",
        "/Users/alice/.buzz",
      ]);
      const compactConfigCalls = harness.spawns[0].peer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(compactConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
        ["thought_level", "low"],
      ]);
      assert.equal(prompts[0], "/compact");

      const cfgRoute = { ...agentType.defaults().config, model: "route:balanced" };
      const routedTracker = createFakeDelivery(cfgRoute, {
        route: async () => ({ model: "gemini-3.8-flash", effort: "medium" }),
      });
      const { turn } = createFakeStandaloneTurn(cfgRoute, "Standalone route test", {
        delivery: routedTracker.delivery,
      });
      assert.deepEqual(await agentType.runOnce!(turn), { ok: true });

      const standalonePeer = harness.spawns[harness.spawns.length - 1].peer;
      const standaloneConfigCalls = standalonePeer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(standaloneConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
        ["thought_level", "medium"],
      ]);

      const lastToolsOpts = harness.toolsOptionsCalls[harness.toolsOptionsCalls.length - 1];
      assert.equal(lastToolsOpts?.contextTokens?.(), 9_800);
    } finally {
      await harness.dispose();
    }
  });
});
