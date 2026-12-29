import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import { extractTokenUsage } from "../src/usage.ts";
import {
  createFakeAgent,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

describe("Buzz 1.0.15 AgentType.usage() reporting", () => {
  it("extracts normalized TokenCounts and optional cost while ignoring bare context-window updates", () => {
    assert.equal(extractTokenUsage({ sessionUpdate: "usage_update", used: 4096, size: 128000 }), undefined);
    assert.equal(extractTokenUsage(null), undefined);

    assert.deepEqual(
      extractTokenUsage({
        inputTokens: 1200,
        outputTokens: 340,
        cachedReadTokens: 800,
        cachedWriteTokens: 150,
        cost: { usd: 0.012, source: "estimated" },
      }),
      {
        tokens: { input: 1200, output: 340, cacheRead: 800, cacheWrite: 150 },
        cost: { usd: 0.012, source: "estimated" },
      },
    );

    assert.deepEqual(
      extractTokenUsage({
        usage: {
          input_tokens: 500,
          output_tokens: 100,
          cache_read_input_tokens: 200,
          total_cost_usd: 0.004,
        },
      }),
      {
        tokens: { input: 500, output: 100, cacheRead: 200 },
        cost: { usd: 0.004, source: "antigravity" },
      },
    );
  });

  it("records per-session usage for conversation and standalone runOnce turns, filters by since, respects abort, and clears on retire", async () => {
    const plugin = await loadPlugin();
    let promptCall = 0;

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            promptCall += 1;
            const sid = String(params.sessionId);
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "session_info_update",
              title: promptCall === 1 ? "Thread Session" : "Watch Session",
            });
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "usage_update",
              used: 2048,
              size: 128000,
            });
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            });
            if (promptCall === 1) {
              return {
                stopReason: "end_turn",
                usage: {
                  inputTokens: 1000,
                  outputTokens: 250,
                  cachedReadTokens: 400,
                },
              };
            }
            // Second call reports token usage via usage_update instead of result.usage
            peer.emitSessionUpdate(sid, {
              sessionUpdate: "usage_update",
              inputTokens: 300,
              outputTokens: 80,
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.equal(typeof agentType.usage, "function");

      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
        model: "gemini-4-neon",
      };
      const agent = createFakeAgent(cfg, { key: "agent-1" });

      const d1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-u",
        rootId: "root-u",
        eventId: "e-u1",
        content: "Analyze logs",
      });
      await agentType.run!(d1.delivery);
      assert.deepEqual(await d1.workingPromises[0], { ok: true });

      const standaloneDelivery = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-watch",
        eventId: "e-watch",
        trigger: { type: "timer", id: "timer-1" },
      });
      const res = await agentType.runOnce!({
        delivery: standaloneDelivery.delivery,
        key: "timer/daily-check",
        signal: new AbortController().signal,
        prompt: async () => "Run daily check",
      });
      assert.deepEqual(res, { ok: true });

      const allSnapshots = await agentType.usage!(agent, {
        since: 0,
        signal: new AbortController().signal,
      });
      assert.equal(allSnapshots.length, 2);

      const threadUsage = allSnapshots.find((s) => s.channelId === "chan-u");
      assert.ok(threadUsage);
      assert.equal(threadUsage.root, "root-u");
      assert.equal(threadUsage.title, "Thread Session");
      assert.deepEqual(threadUsage.gaps, []);
      assert.equal(threadUsage.observations.length, 1);
      assert.equal(threadUsage.observations[0].model, "gemini-4-neon");
      assert.deepEqual(threadUsage.observations[0].tokens, {
        input: 1000,
        output: 250,
        cacheRead: 400,
      });

      const watchUsage = allSnapshots.find((s) => s.wake === "timer/daily-check");
      assert.ok(watchUsage);
      assert.equal(watchUsage.observations.length, 1);
      assert.deepEqual(watchUsage.observations[0].tokens, {
        input: 300,
        output: 80,
      });

      // Filtering by future timestamp returns empty without spawning anything
      const spawnsBefore = harness.spawns.length;
      const none = await agentType.usage!(agent, {
        since: Date.now() + 60_000,
        signal: new AbortController().signal,
      });
      assert.equal(none.length, 0);
      assert.equal(harness.spawns.length, spawnsBefore);

      // Aborted signal rejects cleanly
      const aborted = new AbortController();
      aborted.abort(new Error("aborted"));
      await assert.rejects(
        () => agentType.usage!(agent, { since: 0, signal: aborted.signal }),
        /aborted/,
      );

      // retire() clears stored usage for the agent
      await agentType.retire!("agent-1");
      const afterRetire = await agentType.usage!(agent, {
        since: 0,
        signal: new AbortController().signal,
      });
      assert.equal(afterRetire.length, 0);
    } finally {
      await harness.dispose();
    }
  });
});
