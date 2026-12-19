import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import { FakeRpcError } from "./helpers/fake-acp-peer.ts";
import {
  createFakeAgent,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { createStatefulFakeReact, extractText } from "./helpers/fake-react-renderer.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

const PROVIDER_DEFAULTS_KEY = "com.iloveitaly.antigravity.provider-defaults.v1";

describe("Antigravity Create, Settings, AGENTS.md status & Sandbox UI via apply(ctx)", () => {
  it("renders Provider DialogBody with readiness status, Recheck action, install/auth instructions, and no API-key input", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    let authenticated = false;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      commands: {
        "agy-version": "1.5.18\n",
      },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            if (!authenticated) {
              throw new FakeRpcError(-32000, "Authentication required");
            }
            return {
              sessionId: "probe-ready-1",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-neon",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                },
              ],
            };
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    assert.ok(agentType.provider, "Harness must register provider");

    await agentType.provider.check();

    let closed = 0;
    const mounted = fakeReact.mount(
      agentType.provider.DialogBody as (props: { onClose(): void }) => unknown,
      {
        onClose: () => {
          closed += 1;
        },
      },
    );

    const initialText = mounted.text();
    assert.match(initialText, /sign in|not signed in/i);
    assert.match(initialText, /\bagy\b/);
    assert.match(initialText, /agy acp --login/);
    assert.match(initialText, /GEMINI_API_KEY/);
    assert.match(initialText, /install/i);

    const inputs = mounted.findAll(
      (n) => n.type === "input" || n.type === "PluginUi.Input",
    );
    assert.equal(inputs.length, 0, "Provider DialogBody must not contain any API-key input");

    const recheckBtn = mounted.find(
      (n) =>
        (n.type === "PluginUi.Button" || n.type === "button") &&
        /re-?check/i.test(extractText(n)),
    );
    assert.ok(recheckBtn, "DialogBody must render a Recheck button");

    authenticated = true;
    (recheckBtn.props.onClick as () => void)();
    await mounted.flush();

    assert.equal(agentType.provider.snapshot().readiness, "ready");
    const readyText = mounted.text();
    assert.match(readyText, /ready/i);
    assert.match(readyText, /1\.5\.18/);
    assert.match(readyText, /default model/i);
    assert.match(readyText, /default thinking/i);
    assert.match(readyText, /never.*api key/i);

    const doneBtn = mounted.find(
      (n) =>
        (n.type === "PluginUi.Button" || n.type === "button") &&
        /done|close/i.test(extractText(n)),
    );
    assert.ok(doneBtn, "DialogBody must render a Done button");
    (doneBtn.props.onClick as () => void)();
    assert.equal(closed, 1);

    mounted.unmount();
    await harness.dispose();
  });

  it("renders Create with Workspace (pwd), AGENTS.md detection, isolation toggles, Sandbox toggle (off by default), and dynamic model/thinking slots", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    let agyReady = false;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/.buzz", "/Users/alice/agents/reviewer"],
      files: {
        "/Users/alice/agents/reviewer/AGENTS.md": "# Security Reviewer\nAudit every diff.",
      },
      commands: {
        "agy-version": () => (agyReady ? "1.5.18\n" : null),
        "agy-models": null,
      },
      onSpawn: () => ({
        handlers: {
          "session/new": () => ({
            sessionId: "create-probe-1",
            models: {
              currentModelId: "acme-pro-high",
              availableModels: [
                { modelId: "acme-pro-low", name: "Acme Pro (Low)" },
                { modelId: "acme-pro-medium", name: "Acme Pro (Medium)" },
                { modelId: "acme-pro-high", name: "Acme Pro (High)" },
                { modelId: "acme-pro-xhigh", name: "Acme Pro (XHigh)" },
                { modelId: "acme-fast-low", name: "Acme Fast (Low)" },
                { modelId: "acme-fast-medium", name: "Acme Fast (Medium)" },
                { modelId: "acme-orch", name: "Acme Orchestrator" },
              ],
            },
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: "acme-pro",
                options: [
                  { value: "acme-pro", name: "Acme Pro" },
                  { value: "acme-fast", name: "Acme Fast" },
                  { value: "acme-orch", name: "Acme Orchestrator" },
                ],
              },
              {
                id: "thought_level",
                category: "thought_level",
                currentValue: "high",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra" },
                ],
              },
            ],
          }),
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.equal(typeof agentType.Create, "function");
    assert.equal(typeof agentType.CreateModel, "function");
    assert.equal(typeof agentType.CreateThinking, "function");
    assert.equal(agentType.createModelReportsReadiness, true);

    await agentType.provider!.check();
    assert.equal(agentType.provider!.snapshot().readiness, "attention");

    let config = agentType.defaults().config;
    const readyNotifications: boolean[] = [];
    let openedSettings = 0;

    const mountedCreate = fakeReact.mount<Record<string, unknown>>(
      agentType.Create as (props: Record<string, unknown>) => unknown,
      {
        config,
        disabled: false,
        openSettings: () => {
          openedSettings += 1;
        },
        onChange: (next: AntigravityConfig) => {
          config = next;
        },
      },
    );

    const mountedModel = fakeReact.mount<Record<string, unknown>>(
      agentType.CreateModel as (props: Record<string, unknown>) => unknown,
      {
        config,
        disabled: false,
        openSettings: () => {
          openedSettings += 1;
        },
        onReadyChange: (ready: boolean) => {
          readyNotifications.push(ready);
        },
        onChange: (next: AntigravityConfig) => {
          config = next;
        },
      },
    );

    await mountedCreate.flush();
    await mountedModel.flush();

    assert.match(mountedCreate.text(), /install|agy/i);
    assert.match(mountedModel.text(), /install|agy/i);
    assert.equal(readyNotifications.at(-1), false);

    const setupBtn = mountedCreate.find(
      (n) =>
        (n.type === "PluginUi.Button" || n.type === "button") &&
        /setup|configure|settings/i.test(extractText(n)),
    );
    assert.ok(setupBtn, "Unready Create slot must offer a button to open setup/settings");
    (setupBtn.props.onClick as () => void)();
    assert.equal(openedSettings, 1);

    agyReady = true;
    await agentType.provider!.check();
    await mountedModel.flush();
    assert.equal(readyNotifications.at(-1), true);

    const modelSelect = mountedModel.find((n) => n.type === "select");
    assert.ok(modelSelect, "CreateModel must render a model <select>");
    const modelOptions = mountedModel
      .findAll((n) => n.type === "option")
      .map((o) => ({ value: String(o.props.value ?? ""), label: extractText(o) }));
    assert.deepEqual(
      modelOptions.map((o) => o.value),
      ["", "acme-pro", "acme-fast", "acme-orch"],
    );

    const mountedThinking = fakeReact.mount(
      agentType.CreateThinking as (props: Record<string, unknown>) => unknown,
      {
        config: { ...config, model: "acme-pro", effort: "xhigh" },
        disabled: false,
        onChange: (next: AntigravityConfig) => {
          config = next;
        },
      },
    );
    await mountedThinking.flush();

    const proEffortValues = mountedThinking
      .findAll((n) => n.type === "option")
      .map((o) => String(o.props.value ?? ""));
    assert.deepEqual(proEffortValues, ["", "low", "medium", "high", "xhigh"]);

    config = { ...config, model: "acme-pro", effort: "xhigh" };
    mountedModel.rerender({
      config,
      disabled: false,
      onReadyChange: (ready: boolean) => readyNotifications.push(ready),
      onChange: (next: AntigravityConfig) => {
        config = next;
      },
    });
    const currentModelSelect = mountedModel.find((n) => n.type === "select")!;
    (currentModelSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "acme-fast" },
    });
    assert.equal(config.model, "acme-fast");
    assert.equal(config.effort, "");

    mountedThinking.rerender({
      config,
      disabled: false,
      onChange: (next: AntigravityConfig) => {
        config = next;
      },
    });
    await mountedThinking.flush();
    const fastEffortValues = mountedThinking
      .findAll((n) => n.type === "option")
      .map((o) => String(o.props.value ?? ""));
    assert.deepEqual(fastEffortValues, ["", "low", "medium"]);

    const thinkingSelect = mountedThinking.find((n) => n.type === "select")!;
    (thinkingSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "medium" },
    });
    assert.equal(config.effort, "medium");

    mountedThinking.rerender({
      config: { ...config, model: "acme-orch", effort: "" },
      disabled: false,
      onChange: (next: AntigravityConfig) => {
        config = next;
      },
    });
    await mountedThinking.flush();
    const orchThinkingSelect = mountedThinking.find((n) => n.type === "select");
    assert.ok(orchThinkingSelect);
    assert.equal(orchThinkingSelect.props.disabled, true);

    // Create slot exposes Workspace input, Minimal Buzz prompt, Skip default customizations, Sandbox, and Instructions
    mountedCreate.rerender({
      config,
      disabled: false,
      onChange: (next: AntigravityConfig) => {
        config = next;
      },
    });
    await mountedCreate.flush();

    const wsInput = mountedCreate.find((n) => n.type === "PluginUi.Input");
    assert.ok(wsInput, "Create slot must render Workspace directory (pwd) input");
    assert.equal(config.sandbox, false, "New agent defaults to Full access (sandbox: false)");
    assert.equal(config.workspace, "~/.buzz");
    assert.equal(config.minimalPrompt, false);
    assert.equal(config.includeDefaultCustomizations, true);

    // Update workspace to ~/agents/reviewer and verify AGENTS.md detection
    (wsInput.props.onValueChange as (v: string) => void)("~/agents/reviewer");
    mountedCreate.rerender({
      config,
      disabled: false,
      onChange: (next: AntigravityConfig) => {
        config = next;
      },
    });
    await new Promise((r) => setTimeout(r, 270));
    await mountedCreate.flush();
    assert.equal(config.workspace, "~/agents/reviewer");
    assert.match(mountedCreate.text(), /Found AGENTS\.md.*Security Reviewer/);
    const reviewerResolveCalls = harness.resolveDirectoryCalls.filter(
      (c) => c.path === "~/agents/reviewer",
    );
    assert.ok(reviewerResolveCalls.length >= 1);
    assert.equal(
      reviewerResolveCalls.every((c) => c.options?.create === false),
      true,
      "Create AGENTS.md inspection must never create directories",
    );

    const switches = mountedCreate.findAll((n) => n.type === "PluginUi.Switch");
    assert.equal(switches.length, 3, "Create slot must render 3 switches");

    const minimalSwitch = switches.find((s) => s.props.name === "minimal-prompt")!;
    const skipCustomSwitch = switches.find((s) => s.props.name === "skip-default-customizations")!;
    const sandboxSwitch = switches.find((s) => s.props.name === "sandbox")!;
    assert.equal(minimalSwitch.props.checked, false);
    assert.equal(skipCustomSwitch.props.checked, false);
    assert.equal(sandboxSwitch.props.checked, false);

    (minimalSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    assert.equal(config.minimalPrompt, true);
    (skipCustomSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    assert.equal(config.includeDefaultCustomizations, false);
    (sandboxSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    assert.equal(config.sandbox, true);

    const instructionsTextarea = mountedCreate.find((n) => n.type === "textarea");
    assert.ok(instructionsTextarea, "Create slot must render instructions textarea");
    (instructionsTextarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Be concise and run tests." },
    });
    assert.equal(config.instructions, "Be concise and run tests.");

    mountedCreate.unmount();
    mountedModel.unmount();
    mountedThinking.unmount();
    await harness.dispose();
  });

  it("renders Settings tab (role=settings, splitSettings=true) editing workspace (+ AGENTS.md preview), scope, isolation toggles, Sandbox, and preserving drafts across sections", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/.buzz", "/Users/alice/work/trusted-repo"],
      files: {
        "/Users/alice/work/trusted-repo/AGENTS.md": "# Trusted Repo Rules\nRun pnpm test always.",
      },
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => ({
            sessionId: "settings-probe-1",
            models: {
              currentModelId: "gemini-4-neon-high",
              availableModels: [
                { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
                { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
                { modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
              ],
            },
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
                ],
              },
              {
                id: "thought_level",
                category: "thought_level",
                currentValue: "high",
                options: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          }),
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    const settingsTab = agentType.tabs?.find((t) => t.role === "settings");
    assert.ok(settingsTab, "Harness must register a Settings tab with role: 'settings'");
    assert.equal(settingsTab.splitSettings, true);

    await agentType.provider!.check();

    const agent = createFakeAgent(agentType.defaults().config, { key: "agent-settings-1" });
    const savedConfigs: AntigravityConfig[] = [];
    const typeControlDirtyCalls: boolean[] = [];

    const identityView = fakeReact.mount<Record<string, unknown>>(
      settingsTab.component as (props: Record<string, unknown>) => unknown,
      {
        agent,
        settingsSection: "identity",
        settingsHost: {
          typeControl: (dirty: boolean) => {
            typeControlDirtyCalls.push(dirty);
            return fakeReact.react.createElement("div", { "data-type-control": String(dirty) });
          },
        },
        save: async (next: AntigravityConfig) => {
          savedConfigs.push(next);
        },
      },
    );
    await identityView.flush();

    const identitySelects = identityView.findAll((n) => n.type === "select");
    assert.equal(identitySelects.length, 2);
    (identitySelects[0].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "gemini-3.8-flash" },
    });
    await identityView.flush();

    const updatedIdentitySelects = identityView.findAll((n) => n.type === "select");
    (updatedIdentitySelects[1].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "medium" },
    });
    const textarea = identityView.find((n) => n.type === "textarea");
    assert.ok(textarea);
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Always write tests first." },
    });
    await identityView.flush();
    assert.equal(typeControlDirtyCalls.at(-1), true);
    identityView.unmount();

    const runtimeView = fakeReact.mount<Record<string, unknown>>(
      settingsTab.component as (props: Record<string, unknown>) => unknown,
      {
        agent,
        settingsSection: "runtime",
        save: async (next: AntigravityConfig) => {
          savedConfigs.push(next);
        },
      },
    );
    await runtimeView.flush();

    const runtimeSwitches = runtimeView.findAll((n) => n.type === "PluginUi.Switch");
    assert.equal(runtimeSwitches.length, 3);
    const minimalSwitch = runtimeSwitches.find((s) => s.props.name === "minimal-prompt")!;
    const skipCustomSwitch = runtimeSwitches.find((s) => s.props.name === "skip-default-customizations")!;
    const sandboxSwitch = runtimeSwitches.find((s) => s.props.name === "sandbox")!;

    assert.equal(sandboxSwitch.props.checked, false, "Default Sandbox switch must be OFF (Full access)");
    assert.match(runtimeView.text(), /Full access \(default\)/i);

    (minimalSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    (skipCustomSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    (sandboxSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
    await runtimeView.flush();

    // When sandbox is enabled, Full access notice hides
    assert.equal(/Full access \(default\)/i.test(runtimeView.text()), false);

    // Invalid relative workspace shows validation error
    const wsInput = runtimeView.find((n) => n.type === "PluginUi.Input")!;
    (wsInput.props.onValueChange as (v: string) => void)("relative/bad");
    await runtimeView.flush();
    assert.match(runtimeView.text(), /absolute|~\//i);

    // Fix workspace -> detects AGENTS.md with preview
    const wsInput2 = runtimeView.find((n) => n.type === "PluginUi.Input")!;
    (wsInput2.props.onValueChange as (v: string) => void)("~/work/trusted-repo");
    await new Promise((r) => setTimeout(r, 270));
    await runtimeView.flush();
    assert.match(runtimeView.text(), /Found AGENTS\.md.*Trusted Repo Rules/);
    assert.match(runtimeView.text(), /Preview AGENTS\.md/);

    const scopeSelect = runtimeView.find((n) => n.type === "select")!;
    (scopeSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "channel" },
    });
    await runtimeView.flush();

    const form = runtimeView.find((n) => n.type === "form")!;
    await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
    await runtimeView.flush();

    assert.equal(savedConfigs.length, 1);
    assert.deepEqual(savedConfigs[0], {
      model: "gemini-3.8-flash",
      effort: "medium",
      instructions: "Always write tests first.",
      workspace: "~/work/trusted-repo",
      scope: "channel",
      sandbox: true,
      minimalPrompt: true,
      includeDefaultCustomizations: false,
    });

    const pendingSaves: unknown[] = [];
    const agent2 = createFakeAgent(agentType.defaults().config, { key: "agent-settings-2" });
    const fullView = fakeReact.mount<Record<string, unknown>>(
      settingsTab.component as (props: Record<string, unknown>) => unknown,
      {
        agent: agent2,
        settingsHost: {
          pendingSave: async (cfg?: unknown) => {
            pendingSaves.push(cfg);
          },
        },
        save: async () => {
          throw new Error("save() should not be called when settingsHost.pendingSave is present");
        },
      },
    );
    await fullView.flush();
    const sw2 = fullView
      .findAll((n) => n.type === "PluginUi.Switch")
      .find((s) => s.props.name === "sandbox")!;
    (sw2.props.onCheckedChange as (checked: boolean) => void)(true);
    await fullView.flush();
    const form2 = fullView.find((n) => n.type === "form")!;
    await (form2.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
    assert.equal(pendingSaves.length, 1);
    assert.equal((pendingSaves[0] as AntigravityConfig).sandbox, true);

    runtimeView.unmount();
    fullView.unmount();
    await harness.dispose();
  });

  it("recycles an agent's idle warm ACP Bridge front process on Save for sandbox or customization changes (not Reset) and defensively on next Turn", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      commands: { "agy-version": "1.5.18\n" },
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const settingsTab = agentType.tabs!.find((t) => t.role === "settings")!;

      const configA = agentType.defaults().config;
      const configB = agentType.defaults().config;

      const turnA1 = createFakeDelivery(configA, {
        agent: { ...createFakeDelivery(configA).delivery.agent, key: "agent-a" },
        content: "Turn 1 full access",
      });
      await agentType.run!(turnA1.delivery);
      assert.deepEqual(await turnA1.workingPromises[0], { ok: true });

      const turnB1 = createFakeDelivery(configB, {
        agent: { ...createFakeDelivery(configB).delivery.agent, key: "agent-b" },
        content: "Other agent full access",
      });
      await agentType.run!(turnB1.delivery);
      assert.deepEqual(await turnB1.workingPromises[0], { ok: true });

      assert.equal(harness.spawns.length, 2);
      assert.deepEqual(harness.spawns[0].options.args, []);
      assert.equal(harness.spawns[0].peer.killed, false);
      assert.deepEqual(harness.spawns[1].options.args, []);
      assert.equal(harness.spawns[1].peer.killed, false);

      let committedConfigA = configA;
      const agentA = createFakeAgent(committedConfigA, { key: "agent-a" });
      const mountedSettings = fakeReact.mount<Record<string, unknown>>(
        settingsTab.component as (props: Record<string, unknown>) => unknown,
        {
          agent: agentA,
          settingsSection: "runtime",
          save: async (next: AntigravityConfig) => {
            committedConfigA = next;
          },
        },
      );
      await mountedSettings.flush();

      const sandboxSwitch = mountedSettings
        .findAll((n) => n.type === "PluginUi.Switch")
        .find((s) => s.props.name === "sandbox")!;
      (sandboxSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
      await mountedSettings.flush();

      assert.equal(harness.spawns[0].peer.killed, false);

      const resetBtn = mountedSettings.find(
        (n) =>
          (n.type === "PluginUi.Button" || n.type === "button") &&
          /reset/i.test(extractText(n)),
      )!;
      (resetBtn.props.onClick as () => void)();
      await mountedSettings.flush();

      assert.equal(harness.spawns[0].peer.killed, false);

      const switchesAfterReset = mountedSettings.findAll((n) => n.type === "PluginUi.Switch");
      const sandboxSwitch2 = switchesAfterReset.find((s) => s.props.name === "sandbox")!;
      const skipCustomSwitch = switchesAfterReset.find(
        (s) => s.props.name === "skip-default-customizations",
      )!;
      (sandboxSwitch2.props.onCheckedChange as (checked: boolean) => void)(true);
      (skipCustomSwitch.props.onCheckedChange as (checked: boolean) => void)(true);
      await mountedSettings.flush();
      assert.equal(harness.spawns[0].peer.killed, false, "Still alive until Save");

      const form = mountedSettings.find((n) => n.type === "form")!;
      await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
        preventDefault() {},
      });
      assert.equal(committedConfigA.sandbox, true);
      assert.equal(committedConfigA.includeDefaultCustomizations, false);

      assert.equal(harness.spawns[0].peer.killed, true);
      assert.equal(harness.spawns[1].peer.killed, false);

      const turnA2 = createFakeDelivery(committedConfigA, {
        agent: { ...createFakeDelivery(committedConfigA).delivery.agent, key: "agent-a" },
        content: "Turn 2 sandboxed + workspace-only customizations",
      });
      await agentType.run!(turnA2.delivery);
      assert.deepEqual(await turnA2.workingPromises[0], { ok: true });

      const spawnAfterToggle = harness.spawns[harness.spawns.length - 1];
      assert.deepEqual(spawnAfterToggle.options.args, [
        "--sandbox",
        "--include-default-customizations=false",
      ]);
      assert.equal(spawnAfterToggle.peer.killed, false);

      const turnA3 = createFakeDelivery(
        { ...committedConfigA, sandbox: false, includeDefaultCustomizations: true },
        {
          agent: { ...createFakeDelivery(committedConfigA).delivery.agent, key: "agent-a" },
          content: "Turn 3 back to Full access default",
        },
      );
      await agentType.run!(turnA3.delivery);
      assert.deepEqual(await turnA3.workingPromises[0], { ok: true });

      assert.equal(spawnAfterToggle.peer.killed, true);
      const spawnTurn3 = harness.spawns[harness.spawns.length - 1];
      assert.deepEqual(spawnTurn3.options.args, []);

      mountedSettings.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("drains busy ACP Bridge front processes safely on sandbox change without killing in-flight Turns, while retire() forcefully terminates draining processes", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    const promptResolvers: Map<string, (val: unknown) => void> = new Map();

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params) => {
            const text = (params.prompt as Array<{ text: string }>)[0]?.text ?? "";
            if (text.startsWith("HOLD:")) {
              return new Promise((resolve) => {
                promptResolvers.set(text, resolve);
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
      const settingsTab = agentType.tabs!.find((t) => t.role === "settings")!;
      const baseConfig = agentType.defaults().config;

      const turn1 = createFakeDelivery(baseConfig, {
        agent: { ...createFakeDelivery(baseConfig).delivery.agent, key: "agent-a" },
        channelId: "chan-1",
        rootId: "thread-1",
        eventId: "e-t1",
        content: "HOLD:turn1",
      });
      await agentType.run!(turn1.delivery);
      assert.equal(harness.spawns.length, 1);
      const peer1 = harness.spawns[0].peer;
      assert.deepEqual(harness.spawns[0].options.args, []);
      assert.equal(peer1.killed, false);

      let committedConfig = baseConfig;
      const mountedSettings = fakeReact.mount<Record<string, unknown>>(
        settingsTab.component as (props: Record<string, unknown>) => unknown,
        {
          agent: createFakeAgent(committedConfig, { key: "agent-a" }),
          settingsSection: "runtime",
          save: async (next: AntigravityConfig) => {
            committedConfig = next;
          },
        },
      );
      await mountedSettings.flush();

      const sw = mountedSettings
        .findAll((n) => n.type === "PluginUi.Switch")
        .find((s) => s.props.name === "sandbox")!;
      (sw.props.onCheckedChange as (checked: boolean) => void)(true);
      await mountedSettings.flush();

      const form = mountedSettings.find((n) => n.type === "form")!;
      await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
        preventDefault() {},
      });
      assert.equal(committedConfig.sandbox, true);

      assert.equal(
        peer1.killed,
        false,
        "Saving a sandbox change must drain (not kill) a front process with an active Turn",
      );

      const spawnsBeforeTurn2 = harness.spawns.length;
      const turn2 = createFakeDelivery(committedConfig, {
        agent: { ...createFakeDelivery(committedConfig).delivery.agent, key: "agent-a" },
        channelId: "chan-1",
        rootId: "thread-2",
        eventId: "e-t2",
        content: "QUICK:turn2",
      });
      await agentType.run!(turn2.delivery);
      assert.deepEqual(await turn2.workingPromises[0], { ok: true });

      assert.equal(harness.spawns.length, spawnsBeforeTurn2 + 1);
      const sandboxedSpawn = harness.spawns[harness.spawns.length - 1];
      assert.deepEqual(sandboxedSpawn.options.args, ["--sandbox"]);
      const sandboxedPeer = sandboxedSpawn.peer;
      assert.equal(sandboxedPeer.killed, false);
      assert.equal(peer1.killed, false);

      promptResolvers.get("HOLD:turn1")!({ stopReason: "end_turn" });
      assert.deepEqual(await turn1.workingPromises[0], { ok: true });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(peer1.killed, true);
      assert.equal(sandboxedPeer.killed, false);

      // retire(agentKey) forcefully terminates draining entries
      const turn3 = createFakeDelivery(committedConfig, {
        agent: { ...createFakeDelivery(committedConfig).delivery.agent, key: "agent-a" },
        channelId: "chan-1",
        rootId: "thread-3",
        eventId: "e-t3",
        content: "HOLD:turn3",
      });
      await agentType.run!(turn3.delivery);

      const mountedSettings2 = fakeReact.mount<Record<string, unknown>>(
        settingsTab.component as (props: Record<string, unknown>) => unknown,
        {
          agent: createFakeAgent(committedConfig, { key: "agent-a" }),
          settingsSection: "runtime",
          save: async () => {},
        },
      );
      await mountedSettings2.flush();
      const sw2 = mountedSettings2
        .findAll((n) => n.type === "PluginUi.Switch")
        .find((s) => s.props.name === "sandbox")!;
      (sw2.props.onCheckedChange as (checked: boolean) => void)(false);
      await mountedSettings2.flush();
      const form2 = mountedSettings2.find((n) => n.type === "form")!;
      await (form2.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
        preventDefault() {},
      });
      assert.equal(sandboxedPeer.killed, false);

      await agentType.retire!("agent-a");
      assert.equal(sandboxedPeer.killed, true);

      mountedSettings.unmount();
      mountedSettings2.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("gracefully falls back to plain HTML elements when ctx.reflect.get('ui') is missing, partial, or throws", async () => {
    const plugin = await loadPlugin();

    const scenarios: Array<{
      name: string;
      ui: boolean;
      uiOverride?: Partial<import("@buzz/author").PluginUi> | (() => unknown);
    }> = [
      { name: "ui absent", ui: false },
      { name: "ui empty object", ui: true, uiOverride: {} },
      {
        name: "ui throws",
        ui: true,
        uiOverride: () => {
          throw new Error("ui service unavailable");
        },
      },
    ];

    for (const scenario of scenarios) {
      const fakeReact = createStatefulFakeReact();
      const harness = createFakeBuzzContext({
        react: fakeReact.react,
        capabilities: { ui: scenario.ui },
        uiOverride: scenario.uiOverride,
        commands: { "agy-version": "1.5.18\n" },
      });

      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const settingsTab = agentType.tabs!.find((t) => t.role === "settings")!;

      const dialog = fakeReact.mount(
        agentType.provider!.DialogBody as (props: { onClose(): void }) => unknown,
        { onClose: () => {} },
      );
      const buttons = dialog.findAll((n) => n.type === "button");
      assert.ok(buttons.length >= 2);
      assert.equal(dialog.findAll((n) => n.type === "input").length, 0);
      dialog.unmount();

      let createdConfig = agentType.defaults().config;
      const createView = fakeReact.mount<Record<string, unknown>>(
        agentType.Create as (props: Record<string, unknown>) => unknown,
        {
          config: createdConfig,
          disabled: false,
          onChange: (next: AntigravityConfig) => {
            createdConfig = next;
          },
        },
      );
      const fallbackWorkspaceCreate = createView.find(
        (n) => n.type === "input" && n.props.type === "text",
      );
      assert.ok(fallbackWorkspaceCreate, `${scenario.name}: Create should render fallback workspace <input>`);
      const fallbackInstructions = createView.find((n) => n.type === "textarea");
      assert.ok(fallbackInstructions, `${scenario.name}: Create should render instructions <textarea>`);
      (fallbackInstructions.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "Stay focused." },
      });
      assert.equal(createdConfig.instructions, "Stay focused.");
      assert.equal(createdConfig.sandbox, false);
      createView.unmount();

      const createModelView = fakeReact.mount<Record<string, unknown>>(
        agentType.CreateModel as (props: Record<string, unknown>) => unknown,
        {
          config: createdConfig,
          disabled: false,
          onChange: () => {},
        },
      );
      assert.ok(createModelView.find((n) => n.type === "select"));
      createModelView.unmount();

      const createThinkingView = fakeReact.mount<Record<string, unknown>>(
        agentType.CreateThinking as (props: Record<string, unknown>) => unknown,
        {
          config: createdConfig,
          disabled: false,
          onChange: () => {},
        },
      );
      assert.ok(createThinkingView.find((n) => n.type === "select"));
      createThinkingView.unmount();

      const agent = createFakeAgent(agentType.defaults().config, { key: `agent-${scenario.name}` });
      const saved: AntigravityConfig[] = [];
      const settingsView = fakeReact.mount<Record<string, unknown>>(
        settingsTab.component as (props: Record<string, unknown>) => unknown,
        {
          agent,
          save: async (next: AntigravityConfig) => {
            saved.push(next);
          },
        },
      );
      await settingsView.flush();
      const fallbackWorkspace = settingsView.find(
        (n) => n.type === "input" && n.props.type === "text",
      );
      assert.ok(fallbackWorkspace);
      (fallbackWorkspace.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "~/fallback-dir" },
      });
      await settingsView.flush();
      const sw = settingsView.find(
        (n) => n.type === "input" && n.props.role === "switch" && n.props.name === "sandbox",
      );
      assert.ok(sw);
      (sw.props.onChange as (e: { target: { checked: boolean } }) => void)({
        target: { checked: true },
      });
      await settingsView.flush();
      const form = settingsView.find((n) => n.type === "form")!;
      await (form.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
        preventDefault() {},
      });
      assert.equal(saved.length, 1);
      assert.equal(saved[0].workspace, "~/fallback-dir");
      assert.equal(saved[0].sandbox, true);
      settingsView.unmount();

      await harness.dispose();
    }
  });

  it("exposes provider.DefaultControl matching Claude/Codex Harness defaults and applies saved defaults on Turns", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => ({
            sessionId: "defaults-probe-1",
            models: {
              currentModelId: "gemini-4-neon-high",
              availableModels: [
                { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
                { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
                { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
                { modelId: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
              ],
            },
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-helium", name: "Gemini Helium" },
                  { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
                ],
              },
              {
                id: "thought_level",
                category: "thought_level",
                currentValue: "high",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          }),
          "session/set_config_option": (params) => {
            setConfigCalls.push({
              configId: String(params.configId ?? ""),
              value: String(params.value ?? ""),
            });
            return {};
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    assert.ok(agentType.provider?.DefaultControl, "provider must register DefaultControl");

    await agentType.provider.check();

    let configureClicks = 0;
    const mounted = fakeReact.mount(
      agentType.provider.DefaultControl as (props: { onConfigure(): void }) => unknown,
      {
        onConfigure: () => {
          configureClicks += 1;
        },
      },
    );
    await mounted.flush();

    const trigger = mounted.find(
      (n) => n.type === "button" && n.props["aria-haspopup"] === "menu",
    );
    assert.ok(trigger);
    assert.match(extractText(trigger), /Gemini Helium/);
    assert.match(extractText(trigger), /Default/);
    assert.match(extractText(trigger), /High/);

    // Out-of-the-box turn without explicit overrides applies built-in default Gemini Helium (High)
    const defaultTurn = createFakeDelivery(agentType.defaults().config, {
      eventId: "evt-builtin-default",
      content: "Hello with built-in default",
    });
    await agentType.run!(defaultTurn.delivery);
    assert.deepEqual(await defaultTurn.workingPromises[0], { ok: true });
    assert.ok(
      setConfigCalls.some((c) => c.configId === "model" && c.value === "gemini-helium"),
      "Built-in default turn must select gemini-helium",
    );
    setConfigCalls.length = 0;

    (trigger.props.onClick as () => void)();
    await mounted.flush();

    const geminiFamilyItem = mounted.find(
      (n) => n.props.role === "menuitem" && extractText(n).trim() === "Gemini",
    );
    assert.ok(geminiFamilyItem);

    (geminiFamilyItem.props.onMouseEnter as () => void)();
    await mounted.flush();

    const flashModelItem = mounted.find(
      (n) => n.props.role === "menuitem" && /Gemini 3\.8 Flash/.test(extractText(n)),
    );
    assert.ok(flashModelItem);

    (flashModelItem.props.onMouseEnter as () => void)();
    await mounted.flush();

    const mediumEffortItem = mounted.find(
      (n) => n.props.role === "menuitem" && extractText(n).trim() === "Medium",
    );
    assert.ok(mediumEffortItem);
    (mediumEffortItem.props.onClick as () => void)();
    await mounted.flush();

    const stored = harness.storageData.get(PROVIDER_DEFAULTS_KEY);
    assert.ok(stored, "Selecting a default model + thinking level must persist provider defaults");
    assert.deepEqual(
      {
        model: (JSON.parse(stored) as { model: string }).model,
        effort: (JSON.parse(stored) as { effort: string }).effort,
      },
      { model: "gemini-3.8-flash", effort: "medium" },
    );

    const triggerAfter = mounted.find(
      (n) => n.type === "button" && n.props["aria-haspopup"] === "menu",
    )!;
    (triggerAfter.props.onClick as () => void)();
    await mounted.flush();

    const editConfigItem = mounted.find(
      (n) => n.props.role === "menuitem" && /Edit configuration/.test(extractText(n)),
    );
    assert.ok(editConfigItem);
    (editConfigItem.props.onClick as () => void)();
    assert.equal(configureClicks, 1);

    const turn = createFakeDelivery(agentType.defaults().config, {
      content: "Hello with default model",
    });
    await agentType.run!(turn.delivery);
    assert.deepEqual(await turn.workingPromises[0], { ok: true });
    assert.ok(
      setConfigCalls.some((c) => c.configId === "model" && c.value === "gemini-3.8-flash"),
    );
    assert.ok(
      setConfigCalls.some((c) => c.configId === "thought_level" && c.value === "medium"),
    );

    mounted.unmount();
    await harness.dispose();
  });

  it("disables CreateThinking on route:* models, reconciles external savedConfig changes, expires drafts after 100ms unmount, renders SaveButton, and navigates DefaultControl via keyboard", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      capabilities: { saveButtonUi: true },
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => ({
            sessionId: "ui-route-probe",
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: "gemini-4-pro",
                options: [{ value: "gemini-4-pro", name: "Gemini 4 Pro" }],
              },
              {
                id: "thought_level",
                category: "thought_level",
                currentValue: "medium",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          }),
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      await agentType.provider!.check();

      const ThinkingComp = agentType.CreateThinking as (props: unknown) => unknown;
      const routeThinkingMount = fakeReact.mount(ThinkingComp, {
        config: {
          ...agentType.defaults().config,
          model: "route:balanced",
          effort: "high",
        },
        disabled: false,
        onChange: () => {},
      });
      await routeThinkingMount.flush();
      const thinkingSelect = routeThinkingMount.find((n) => n.type === "select");
      assert.ok(thinkingSelect);
      assert.equal(thinkingSelect.props.disabled, true);
      assert.match(extractText(thinkingSelect), /Automatic/);
      routeThinkingMount.unmount();

      const SettingsTabComp = agentType.tabs![0].component as (props: unknown) => unknown;
      const initialSaved: AntigravityConfig = {
        ...agentType.defaults().config,
        model: "gemini-4-pro",
        effort: "low",
        instructions: "Initial inst",
      };
      const settingsMount = fakeReact.mount(SettingsTabComp, {
        agent: createFakeAgent(initialSaved, { key: "agent-reconcile" }),
        save: async () => {},
      });
      await settingsMount.flush();

      const saveBtn = settingsMount.find((n) => n.type === "Buzz.SaveButton");
      assert.ok(saveBtn, "SettingsTab must render ctx.agents.ui.SaveButton when provided");

      // Edit instructions locally while keeping model untouched
      const textarea = settingsMount.find((n) => n.type === "textarea");
      assert.ok(textarea);
      (textarea.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "Edited locally" },
      });
      await settingsMount.flush();

      // External update arrives on savedConfig changing model -> adopts model, keeps Edited locally
      settingsMount.rerender({
        agent: createFakeAgent(
          { ...initialSaved, model: "gemini-4-updated" },
          { key: "agent-reconcile" },
        ),
        save: async () => {},
      });
      await settingsMount.flush();

      const modelSelectAfter = settingsMount.find(
        (n) => n.type === "select" && n.props["aria-label"] === "Model",
      );
      const textareaAfter = settingsMount.find((n) => n.type === "textarea");
      assert.equal(modelSelectAfter?.props.value, "gemini-4-updated");
      assert.equal(textareaAfter?.props.value, "Edited locally");

      // Unmount and verify draft expires after 100ms window
      settingsMount.unmount();
      await new Promise((r) => setTimeout(r, 150));

      const remounted = fakeReact.mount(SettingsTabComp, {
        agent: createFakeAgent(
          { ...initialSaved, model: "gemini-4-updated" },
          { key: "agent-reconcile" },
        ),
        save: async () => {},
      });
      await remounted.flush();
      assert.equal(remounted.find((n) => n.type === "textarea")?.props.value, "Initial inst");
      remounted.unmount();

      // Keyboard navigation check for ProviderDefaultControl
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const prevDoc = (globalThis as Record<string, unknown>).document;
      (globalThis as Record<string, unknown>).document = {
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          listeners.get(type)?.delete(fn);
        },
      };

      try {
        const ctrlMount = fakeReact.mount(
          agentType.provider!.DefaultControl as (props: { onConfigure(): void }) => unknown,
          { onConfigure: () => {} },
        );
        await ctrlMount.flush();
        const trigger = ctrlMount.find(
          (n) => n.type === "button" && n.props["aria-haspopup"] === "menu",
        )!;
        (trigger.props.onClick as () => void)();
        await ctrlMount.flush();

        const keyHandlers = Array.from(listeners.get("keydown") ?? []);
        assert.ok(keyHandlers.length > 0);
        const dispatchKey = async (key: string) => {
          for (const h of Array.from(listeners.get("keydown") ?? [])) {
            h({ key, preventDefault: () => {}, stopPropagation: () => {} });
          }
          await ctrlMount.flush();
        };

        await dispatchKey("ArrowDown");
        assert.ok(ctrlMount.find((n) => n.props["aria-label"] === "Gemini models"));
        await dispatchKey("ArrowRight");
        assert.ok(ctrlMount.find((n) => n.props["aria-label"] === "Gemini 4 Pro thinking"));
        await dispatchKey("Escape");
        assert.equal(ctrlMount.find((n) => n.props.role === "menu"), undefined);
        ctrlMount.unmount();
      } finally {
        if (prevDoc === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          (globalThis as Record<string, unknown>).document = prevDoc;
        }
      }
    } finally {
      await harness.dispose();
    }
  });

  it("uses Buzz 1.0.14 PluginUi controls (Select with grouped families, SettingsGroup, SwitchPreferenceRow, EmptyState, Menu with menuItemKinds)", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    let authed = false;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      capabilities: { ui14: true },
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            if (!authed) {
              throw new FakeRpcError(-32000, "Authentication required");
            }
            return {
              sessionId: "ui14-probe",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-neon",
                  options: [
                    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
                  ],
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "high",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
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
      await agentType.provider!.check();

      // Unready SettingsTab renders EmptyState for readiness banner
      const SettingsTab = agentType.tabs![0].component as (props: unknown) => unknown;
      const agent = createFakeAgent(agentType.defaults().config, { key: "agent-ui14" });
      const settingsMount = fakeReact.mount(SettingsTab, {
        agent,
        save: async () => {},
      });
      await settingsMount.flush();
      assert.ok(
        settingsMount.find((n) => n.type === "PluginUi.EmptyState"),
        "ReadinessHint must use PluginUi.EmptyState when available",
      );
      assert.ok(
        settingsMount.find((n) => n.type === "PluginUi.SettingsGroup"),
        "SettingsTab must use PluginUi.SettingsGroup",
      );
      assert.ok(
        settingsMount.find((n) => n.type === "PluginUi.SwitchPreferenceRow"),
        "SettingsTab must use PluginUi.SwitchPreferenceRow",
      );

      // Become ready and verify grouped PluginUi.Select + PluginUi.Menu with submenus
      authed = true;
      await agentType.provider!.check();
      await settingsMount.flush();

      const modelSelect = settingsMount.find(
        (n) => n.type === "PluginUi.Select" && n.props.label === "Model",
      );
      assert.ok(modelSelect, "Model picker must use PluginUi.Select");
      const groups = modelSelect.props.groups as Array<{ label: string }>;
      assert.ok(Array.isArray(groups) && groups.some((g) => g.label === "Gemini"));
      assert.ok(groups.some((g) => g.label === "Claude"));
      settingsMount.unmount();

      let configured = 0;
      const defaultCtrl = fakeReact.mount(
        agentType.provider!.DefaultControl as (props: { onConfigure(): void }) => unknown,
        {
          onConfigure: () => {
            configured += 1;
          },
        },
      );
      await defaultCtrl.flush();

      const menuNode = defaultCtrl.find((n) => n.type === "PluginUi.Menu");
      assert.ok(menuNode, "ProviderDefaultControl must use PluginUi.Menu when menuItemKinds is true");
      const items = menuNode.props.items as Array<Record<string, unknown>>;
      const claudeSub = items.find((i) => i.kind === "submenu" && i.label === "Claude") as
        | { items: Array<Record<string, unknown>> }
        | undefined;
      assert.ok(claudeSub, "Menu must include family submenu");
      const sonnetEntry = claudeSub.items[0];
      assert.equal(sonnetEntry.label, "Claude Sonnet 4");
      const editAction = items.find((i) => i.kind === "action" && i.label === "Edit configuration") as
        | { onSelect: () => void }
        | undefined;
      assert.ok(editAction);
      editAction.onSelect();
      assert.equal(configured, 1);
      defaultCtrl.unmount();

      // Buzz 1.0.15 CreateConfiguration, Accordion (AGENTS.md preview), and Badge
      const v15Harness = createFakeBuzzContext({
        react: fakeReact.react,
        capabilities: { ui14: true },
        existingDirs: ["/Users/test/repo"],
        files: {
          "/Users/test/repo/AGENTS.md": "# Reviewer\nReview PRs carefully.\n",
        },
        commands: { "agy-version": "1.5.18\n" },
        onSpawn: () => ({
          handlers: {
            "session/new": () => ({
              sessionId: "ui15-probe",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-neon",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "high",
                  options: [{ value: "high", name: "High" }],
                },
              ],
            }),
          },
        }),
      });
      try {
        await plugin.apply(v15Harness.ctx);
        const v15Type = v15Harness.getRegisteredType<AntigravityConfig>("antigravity");
        await v15Type.provider!.check();

        assert.equal(typeof v15Type.CreateConfiguration, "function");
        const CreateConfigComp = v15Type.CreateConfiguration as (props: unknown) => unknown;
        const readyChanges: boolean[] = [];
        const cfgMount = fakeReact.mount(CreateConfigComp, {
          config: v15Type.defaults().config,
          disabled: false,
          onChange: () => {},
          onReadyChange: (r: boolean) => readyChanges.push(r),
          harnessControl: fakeReact.react.createElement("div", { "data-harness": "row" }),
        });
        await cfgMount.flush();
        assert.ok(cfgMount.find((n) => n.type === "PluginUi.SettingsGroup"));
        assert.equal(
          cfgMount.findAll((n) => n.type === "PluginUi.PreferenceRow").length,
          2,
          "CreateConfiguration must render Model and Thinking PreferenceRows",
        );
        assert.equal(readyChanges[readyChanges.length - 1], true);
        cfgMount.unmount();

        // rowsOnly omits the outer SettingsGroup
        const rowsOnlyMount = fakeReact.mount(CreateConfigComp, {
          config: v15Type.defaults().config,
          disabled: false,
          rowsOnly: true,
          onChange: () => {},
          harnessControl: fakeReact.react.createElement("div", { "data-harness": "row" }),
        });
        await rowsOnlyMount.flush();
        assert.equal(rowsOnlyMount.find((n) => n.type === "PluginUi.SettingsGroup"), undefined);
        assert.equal(rowsOnlyMount.findAll((n) => n.type === "PluginUi.PreferenceRow").length, 2);
        rowsOnlyMount.unmount();

        // SettingsTab renders Badge + Accordion for AGENTS.md preview
        const V15Settings = v15Type.tabs![0].component as (props: unknown) => unknown;
        const sMount = fakeReact.mount(V15Settings, {
          agent: createFakeAgent(
            { ...v15Type.defaults().config, workspace: "~/repo" },
            { key: "agent-ui15" },
          ),
          settingsSection: "runtime",
          save: async () => {},
        });
        await sMount.flush();
        assert.ok(
          sMount.find((n) => n.type === "PluginUi.Badge" && n.props.tone === "success"),
          "Found AGENTS.md must render success PluginUi.Badge",
        );
        assert.ok(
          sMount.find((n) => n.type === "PluginUi.Accordion"),
          "AGENTS.md preview must render PluginUi.Accordion when available",
        );
        sMount.unmount();
      } finally {
        await v15Harness.dispose();
      }

      // Buzz 1.0.18 (#5429): ProviderDialogBody renders warning PluginUi.Badge when readiness is "attention"
      const attentionHarness = createFakeBuzzContext({
        react: fakeReact.react,
        capabilities: { ui14: true },
        commands: { "agy-version": null },
      });
      try {
        await plugin.apply(attentionHarness.ctx);
        const attentionType = attentionHarness.getRegisteredType<AntigravityConfig>("antigravity");
        await attentionType.provider!.check();
        assert.equal(attentionType.provider!.snapshot().readiness, "attention");

        const DialogBody = attentionType.provider!.DialogBody as (props: {
          onClose: () => void;
        }) => unknown;
        const dMount = fakeReact.mount(DialogBody, { onClose: () => {} });
        await dMount.flush();
        assert.ok(
          dMount.find((n) => n.type === "PluginUi.Badge" && n.props.tone === "warning"),
          "ProviderDialogBody must render warning PluginUi.Badge when setup needs attention",
        );
        dMount.unmount();
      } finally {
        await attentionHarness.dispose();
      }
    } finally {
      await harness.dispose();
    }
  });
});
