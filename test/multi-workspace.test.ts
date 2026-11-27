import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

const BINDINGS_PREFIX = "com.iloveitaly.antigravity.sessions.v1:";

describe("Multi-workspace agent instances tied to distinct pwd folders and AGENTS.md", () => {
  it("runs two agents concurrently with isolated agy acp processes, distinct cwds, separate bindings, and independent isolation flags", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const reviewerHandle = createFakeAgentHandle({
        key: "agent-reviewer",
        name: "Reviewer",
        pubkey: "pubkey-reviewer",
      });
      const writerHandle = createFakeAgentHandle({
        key: "agent-writer",
        name: "Writer",
        pubkey: "pubkey-writer",
      });

      const reviewerConfig: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "/workspaces/reviewer",
        minimalPrompt: true,
        includeDefaultCustomizations: false,
        sandbox: false,
        instructions: "",
      };

      const writerConfig: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "/workspaces/writer",
        minimalPrompt: false,
        includeDefaultCustomizations: true,
        sandbox: true,
        instructions: "Write clear release notes.",
      };

      const dReviewer = createFakeDelivery(reviewerConfig, {
        agent: reviewerHandle,
        channelId: "chan-shared",
        eventId: "evt-rev-1",
        content: "Review this PR",
      });
      const dWriter = createFakeDelivery(writerConfig, {
        agent: writerHandle,
        channelId: "chan-shared",
        eventId: "evt-wri-1",
        content: "Draft release notes",
      });

      await Promise.all([
        agentType.run!(dReviewer.delivery),
        agentType.run!(dWriter.delivery),
      ]);

      assert.deepEqual(await dReviewer.workingPromises[0], { ok: true });
      assert.deepEqual(await dWriter.workingPromises[0], { ok: true });

      // Must spawn two separate agy acp processes with their respective cwds and CLI flags
      assert.equal(harness.spawns.length, 2);

      const reviewerSpawn = harness.spawns.find(
        (s) => s.options.cwd === "/workspaces/reviewer",
      )!;
      const writerSpawn = harness.spawns.find(
        (s) => s.options.cwd === "/workspaces/writer",
      )!;
      assert.ok(reviewerSpawn, "expected dedicated spawn for /workspaces/reviewer");
      assert.ok(writerSpawn, "expected dedicated spawn for /workspaces/writer");
      assert.notEqual(reviewerSpawn.peer, writerSpawn.peer);

      assert.deepEqual(reviewerSpawn.options.args, [
        "--include-default-customizations=false",
      ]);
      assert.deepEqual(writerSpawn.options.args, ["--sandbox"]);

      // Verify session/new cwd and _meta system prompt separation
      const revNew = reviewerSpawn.peer.requests.find((r) => r.method === "session/new")!;
      assert.equal(revNew.params?.cwd, "/workspaces/reviewer");
      const revAppend = (
        revNew.params?._meta as { antigravity?: { systemPrompt?: { append?: string } } }
      )?.antigravity?.systemPrompt?.append ?? "";
      assert.match(revAppend, /You are Reviewer \(pubkey pubkey-reviewer\)/);
      assert.match(revAppend, /Current working directory: \/workspaces\/reviewer/);
      assert.match(revAppend, /AGENTS\.md/);
      assert.equal(/System prompt for/.test(revAppend), false, "minimalPrompt must skip kit.systemPrompt");

      const wriNew = writerSpawn.peer.requests.find((r) => r.method === "session/new")!;
      assert.equal(wriNew.params?.cwd, "/workspaces/writer");
      const wriAppend = (
        wriNew.params?._meta as { antigravity?: { systemPrompt?: { append?: string } } }
      )?.antigravity?.systemPrompt?.append ?? "";
      assert.match(wriAppend, /System prompt for \/workspaces\/writer/);
      assert.match(wriAppend, /Write clear release notes\./);

      // Separate persisted bindings per agent key
      const revBindings = JSON.parse(
        harness.storageData.get(`${BINDINGS_PREFIX}agent-reviewer`) ?? "{}",
      ) as Record<string, { workspace: string }>;
      const wriBindings = JSON.parse(
        harness.storageData.get(`${BINDINGS_PREFIX}agent-writer`) ?? "{}",
      ) as Record<string, { workspace: string }>;

      assert.equal(revBindings["chan-shared/evt-rev-1"]?.workspace, "/workspaces/reviewer");
      assert.equal(wriBindings["chan-shared/evt-wri-1"]?.workspace, "/workspaces/writer");
    } finally {
      await harness.dispose();
    }
  });
});
