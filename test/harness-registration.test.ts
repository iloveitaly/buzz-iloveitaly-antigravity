import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgent,
  createFakeBuzzContext,
  type FakeVNode,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

describe("Antigravity Harness registration via apply(ctx)", () => {
  it("registers the Antigravity Harness with Full access default, isolation defaults, summary(), and classic-JSX icon", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();

    await plugin.apply(harness.ctx);

    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    assert.equal(agentType.id, "antigravity");
    assert.equal(agentType.title, "Antigravity");
    assert.equal(agentType.resumes, true);
    assert.equal(agentType.supportsGuardedWake, true);
    assert.equal(agentType.conversationAddsAttention, true);
    assert.equal(agentType.invocationRouting, true);
    assert.equal(agentType.conversationFolders, true);
    assert.equal(agentType.conversationSections, true);
    assert.equal(agentType.notes, true);
    assert.equal(agentType.tabs?.[0]?.role, "settings");
    assert.equal(agentType.tabs?.[0]?.splitSettings, true);
    assert.equal(agentType.tabs?.[0]?.reconcilesConfig, true);
    assert.equal(typeof agentType.sessions?.ready, "function");
    assert.equal(agentType.timeoutMs, 30 * 60_000);
    assert.deepEqual(agentType.skillFolders, [
      "~/.gemini/config/skills",
      "~/.agents/skills",
    ]);
    assert.ok(
      typeof agentType.protectionUnavailable === "string" &&
        agentType.protectionUnavailable.length > 0,
      "protectionUnavailable must explain why protected mode is unavailable",
    );

    const defaults = agentType.defaults();
    assert.deepEqual(defaults.config, {
      model: "",
      effort: "",
      instructions: "",
      workspace: "~/.buzz",
      scope: "thread",
      sandbox: false,
      minimalPrompt: false,
      includeDefaultCustomizations: true,
    });

    // Returns fresh config objects on each call
    assert.notEqual(agentType.defaults().config, defaults.config);

    // summary() formats workspace + active isolation/sandbox flags
    assert.equal(typeof agentType.summary, "function");
    assert.equal(
      agentType.summary!(createFakeAgent(defaults.config)),
      "~/.buzz",
    );
    assert.equal(
      agentType.summary!(
        createFakeAgent({
          ...defaults.config,
          workspace: "~/agents/reviewer",
          minimalPrompt: true,
          includeDefaultCustomizations: false,
          sandbox: true,
        }),
      ),
      "~/agents/reviewer · minimal prompt · workspace-only customizations · sandbox",
    );

    // describeMigration includes all settings and override flags
    const migration = agentType.describeMigration!(defaults.config);
    assert.equal(migration.length, 5);
    assert.equal(migration.every((item) => item.isOverride === false), true);
    assert.match(
      migration.find((item) => item.id === "sandbox")?.label ?? "",
      /Full access/i,
    );

    // Icon renders via ctx.react (classic JSX)
    assert.equal(typeof agentType.icon, "function");
    const Icon = agentType.icon as (props: {
      size?: number | string;
      "aria-hidden"?: boolean;
    }) => unknown;
    const vnode = Icon({ size: 20, "aria-hidden": true }) as FakeVNode;
    assert.equal(vnode.$$type, "fake-element");
    assert.equal(vnode.type, "svg");
    assert.equal(vnode.props.width, 20);
    assert.equal(vnode.props.height, 20);
    assert.equal(vnode.props.fill, "currentColor");
  });

  it("carries and adopts instructions, valid workspace, and scope across harness migrations", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();
    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.equal(typeof agentType.carry, "function");
    assert.equal(typeof agentType.adopt, "function");
    assert.ok(
      typeof agentType.migrationWarning === "string" && agentType.migrationWarning.length > 0,
      "migrationWarning must be set",
    );

    const carried = agentType.carry!({
      model: "gemini-4-neon",
      effort: "high",
      instructions: "Always run tests before replying.",
      workspace: "~/code/project",
      scope: "channel",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    });
    assert.deepEqual(carried, {
      instructions: "Always run tests before replying.",
      workspace: "~/code/project",
      sessionScope: "channel",
    });

    const carriedMinimal = agentType.carry!({
      model: "",
      effort: "",
      instructions: "   ",
      workspace: "relative/not-valid",
      scope: "thread",
      sandbox: false,
      minimalPrompt: false,
      includeDefaultCustomizations: true,
    });
    assert.deepEqual(carriedMinimal, {
      sessionScope: "thread",
    });

    const base = agentType.defaults().config;
    const adopted = agentType.adopt!(
      {
        instructions: "Be concise.",
        workspace: "/Users/dev/repo",
        sessionScope: "channel",
      },
      base,
    );
    assert.deepEqual(adopted, {
      model: "",
      effort: "",
      instructions: "Be concise.",
      workspace: "/Users/dev/repo",
      scope: "channel",
      sandbox: false,
      minimalPrompt: false,
      includeDefaultCustomizations: true,
    });

    const adoptedFallback = agentType.adopt!(
      {
        instructions: "",
        workspace: "not/absolute",
        sessionScope: "community",
      },
      {
        ...base,
        instructions: "Existing instructions",
        workspace: "~/existing",
        scope: "thread",
        sandbox: true,
        minimalPrompt: true,
        includeDefaultCustomizations: false,
      },
    );
    assert.deepEqual(adoptedFallback, {
      model: "",
      effort: "",
      instructions: "Existing instructions",
      workspace: "~/existing",
      scope: "thread",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    });
  });

  it("limits syncedSettings to model, effort, and scope while preserving device-local settings", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();
    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.ok(agentType.syncedSettings, "syncedSettings must be defined");
    assert.deepEqual(agentType.syncedSettings.schema, {
      model: "string",
      effort: "string",
      scope: ["thread", "channel"],
    });

    const localConfig: AntigravityConfig = {
      model: "stale-model",
      effort: "high",
      instructions: "Keep me local",
      workspace: "~/work/local-repo",
      scope: "channel",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    };

    const updated = agentType.syncedSettings.withSynced(localConfig, {
      model: "gemini-3.8-flash",
      effort: "medium",
      scope: "thread",
      workspace: "/should/be/ignored",
      sandbox: "false",
    });
    assert.deepEqual(updated, {
      model: "gemini-3.8-flash",
      effort: "medium",
      instructions: "Keep me local",
      workspace: "~/work/local-repo",
      scope: "thread",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    });

    const resetOmitted = agentType.syncedSettings.withSynced(localConfig, {});
    assert.deepEqual(resetOmitted, {
      model: "",
      effort: "",
      instructions: "Keep me local",
      workspace: "~/work/local-repo",
      scope: "thread",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    });
  });

  it("readFile delegates workspace-relative reads to ctx.host.readFile for unprotected agents", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      files: {
        "/Users/alice/work/demo/README.md": "# Hello Antigravity\n",
      },
    });
    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const agent = createFakeAgent({
      ...agentType.defaults().config,
      workspace: "~/work/demo",
    });

    assert.equal(typeof agentType.readFile, "function");
    const bytes = await agentType.readFile!(
      agent,
      "README.md",
      new AbortController().signal,
    );

    assert.equal(new TextDecoder().decode(bytes), "# Hello Antigravity\n");
    assert.deepEqual(harness.resolveDirectoryCalls, [
      { path: "~/work/demo", options: { create: false } },
    ]);
    assert.deepEqual(harness.readFileCalls, [
      { path: "README.md", options: { cwd: "/Users/alice/work/demo" } },
    ]);
  });

  it("readFile rejects Buzz protected agents and aborted signals without calling ctx.host.readFile", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      files: {
        "/Users/test/.buzz/secret.txt": "classified",
      },
    });
    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    const protectedAgent = createFakeAgent(agentType.defaults().config, {
      protection: { mode: "native" },
    });

    await assert.rejects(
      () =>
        agentType.readFile!(
          protectedAgent,
          "secret.txt",
          new AbortController().signal,
        ),
      /protected/i,
    );
    assert.equal(harness.readFileCalls.length, 0);
    assert.equal(harness.resolveDirectoryCalls.length, 0);

    const unprotectedAgent = createFakeAgent(agentType.defaults().config);
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    await assert.rejects(
      () => agentType.readFile!(unprotectedAgent, "secret.txt", controller.signal),
      /user cancelled/,
    );
    assert.equal(harness.readFileCalls.length, 0);
  });

  it("degrades gracefully in non-desktop environments missing host.spawn or host.serveMcp", async () => {
    const plugin = await loadPlugin();

    for (const capabilities of [
      { spawn: false, serveMcp: true, readFile: false, resolveDirectory: false, ui: false, transcriptUi: false },
      { spawn: true, serveMcp: false, readFile: false, resolveDirectory: false, ui: false, transcriptUi: false },
      { spawn: false, serveMcp: false, readFile: false, resolveDirectory: false, ui: false, transcriptUi: false },
    ]) {
      const harness = createFakeBuzzContext({ desktop: false, capabilities });

      await assert.doesNotReject(() => Promise.resolve(plugin.apply(harness.ctx)));

      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.equal(agentType.id, "antigravity");
      assert.equal(agentType.defaults().config.sandbox, false);
      assert.equal(harness.spawns.length, 0);
      assert.equal(harness.mcpServers.length, 0);
      assert.equal(harness.runCommandCalls.length, 0);

      const agent = createFakeAgent(agentType.defaults().config);
      await assert.rejects(
        () => agentType.readFile!(agent, "README.md", new AbortController().signal),
        /Buzz Desktop/i,
      );

      await assert.doesNotReject(() => harness.dispose());
    }
  });
});
