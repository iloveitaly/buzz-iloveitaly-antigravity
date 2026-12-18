import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import { FakeRpcError } from "./helpers/fake-acp-peer.ts";
import {
  createFakeAgent,
  createFakeBuzzContext,
  createFakeDelivery,
  type FakeVNode,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

describe("Provider readiness & dynamic model/thinking discovery via apply(ctx)", () => {
  it("checks agy --version and ACP session/new auth, reporting ready, missing-binary attention, and -32000 auth attention reactively", async () => {
    const plugin = await loadPlugin();

    const readyHarness = createFakeBuzzContext({
      commands: {
        "agy-version": "1.5.18\n",
      },
    });
    await plugin.apply(readyHarness.ctx);
    const readyType = readyHarness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.ok(readyType.provider, "Harness must register AgentProvider");
    const readyTransitions: string[] = [];
    const unsubscribe = readyType.provider.subscribe(() => {
      readyTransitions.push(readyType.provider!.snapshot().readiness);
    });

    await readyType.provider.check();
    unsubscribe();

    assert.deepEqual(readyTransitions, ["checking", "ready"]);
    assert.equal(readyType.provider.snapshot().readiness, "ready");
    assert.deepEqual(
      readyHarness.runCommandCalls.map((c) => c.id),
      ["agy-version"],
    );
    assert.equal(readyHarness.spawns.length, 1);
    assert.deepEqual(readyHarness.spawns[0].options.args, ["--sandbox"]);
    const readyPeer = readyHarness.spawns[0].peer;
    assert.deepEqual(
      readyPeer.requests.map((r) => r.method),
      ["initialize", "session/new", "session/close"],
      "readiness probe must run initialize -> session/new -> session/close without session/prompt",
    );
    assert.equal(readyPeer.killed, true, "short-lived probe process must be terminated after check");
    assert.equal(readyHarness.storageData.size, 0, "provider must never persist credentials");
    await readyHarness.dispose();

    const missingHarness = createFakeBuzzContext({
      commands: {
        "agy-version": null,
      },
    });
    await plugin.apply(missingHarness.ctx);
    const missingType = missingHarness.getRegisteredType<AntigravityConfig>("antigravity");

    const missingTransitions: string[] = [];
    missingType.provider!.subscribe(() => {
      missingTransitions.push(missingType.provider!.snapshot().readiness);
    });

    await missingType.provider!.check();

    assert.deepEqual(missingTransitions, ["checking", "attention"]);
    const missingSnap = missingType.provider!.snapshot();
    assert.equal(missingSnap.readiness, "attention");
    assert.equal(Boolean(missingSnap.blocking), false, "attention dialog must remain dismissible");
    assert.match(missingSnap.attentionDescription ?? "", /agy/i);
    assert.match(missingSnap.attentionDescription ?? "", /install/i);
    assert.equal(missingHarness.spawns.length, 0, "must not spawn agy acp when binary is missing");
    await missingHarness.dispose();

    const unauthHarness = createFakeBuzzContext({
      commands: {
        "agy-version": "1.5.18\n",
      },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            throw new FakeRpcError(-32000, "Authentication required");
          },
        },
      }),
    });
    await plugin.apply(unauthHarness.ctx);
    const unauthType = unauthHarness.getRegisteredType<AntigravityConfig>("antigravity");

    const unauthTransitions: string[] = [];
    unauthType.provider!.subscribe(() => {
      unauthTransitions.push(unauthType.provider!.snapshot().readiness);
    });

    await unauthType.provider!.check();

    assert.deepEqual(unauthTransitions, ["checking", "attention"]);
    const unauthSnap = unauthType.provider!.snapshot();
    assert.equal(unauthSnap.readiness, "attention");
    assert.equal(Boolean(unauthSnap.blocking), false, "unauthenticated dialog must remain dismissible");
    assert.match(unauthSnap.attentionDescription ?? "", /agy acp --login/);
    assert.match(unauthSnap.attentionDescription ?? "", /GEMINI_API_KEY/);
    assert.equal(unauthHarness.spawns.length, 1);
    assert.equal(unauthHarness.spawns[0].peer.killed, true);
    assert.equal(unauthHarness.storageData.size, 0, "provider must never store raw credentials");
    await unauthHarness.dispose();
  });

  it("reports non-desktop attention without throwing, renders DialogBody with or without PluginUi, and kills in-flight probes on ctx.effect unload", async () => {
    const plugin = await loadPlugin();

    const noSpawnHarness = createFakeBuzzContext({
      desktop: false,
      capabilities: { spawn: false, serveMcp: true, ui: false },
    });
    await plugin.apply(noSpawnHarness.ctx);
    const noSpawnType = noSpawnHarness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.equal(noSpawnType.provider!.snapshot().readiness, "attention");
    assert.match(noSpawnType.provider!.snapshot().attentionDescription ?? "", /Buzz Desktop/i);
    await assert.doesNotReject(() => Promise.resolve(noSpawnType.provider!.check()));
    assert.equal(noSpawnType.provider!.snapshot().readiness, "attention");
    assert.equal(noSpawnHarness.runCommandCalls.length, 0);
    assert.equal(noSpawnHarness.spawns.length, 0);

    const DialogWithoutUi = noSpawnType.provider!.DialogBody as (props: { onClose(): void }) => unknown;
    const vnodeNoUi = DialogWithoutUi({ onClose: () => {} }) as FakeVNode;
    assert.equal(vnodeNoUi.$$type, "fake-element");
    await noSpawnHarness.dispose();

    const noCmdHarness = createFakeBuzzContext({ desktop: true });
    delete (noCmdHarness.ctx.host as { runCommand?: unknown }).runCommand;
    await plugin.apply(noCmdHarness.ctx);
    const noCmdType = noCmdHarness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.equal(noCmdType.provider!.snapshot().readiness, "attention");
    assert.match(noCmdType.provider!.snapshot().attentionDescription ?? "", /Buzz Desktop/i);
    await assert.doesNotReject(() => Promise.resolve(noCmdType.provider!.check()));
    assert.equal(noCmdHarness.spawns.length, 0);

    const DialogWithUi = noCmdType.provider!.DialogBody as (props: { onClose(): void }) => unknown;
    const vnodeWithUi = DialogWithUi({ onClose: () => {} }) as FakeVNode;
    assert.equal(vnodeWithUi.$$type, "fake-element");
    await noCmdHarness.dispose();

    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    const hangHarness = createFakeBuzzContext({
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            probeStarted();
            return new Promise(() => {});
          },
        },
      }),
    });
    await plugin.apply(hangHarness.ctx);
    const hangType = hangHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const checkPromise = Promise.resolve(hangType.provider!.check());
    await probeStartedPromise;

    await hangHarness.dispose();
    await assert.doesNotReject(() => checkPromise);
    assert.equal(hangHarness.spawns.length, 1);
    assert.equal(hangHarness.spawns[0].peer.killed, true);
  });

  it("discovers models and per-model efforts dynamically via ACP probe, caches results, and invalidates on provider.check()", async () => {
    const plugin = await loadPlugin();
    let probeGeneration = 1;

    const harness = createFakeBuzzContext({
      commands: { "agy-version": "1.5.18\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            if (probeGeneration === 1) {
              return {
                sessionId: "probe-sess-1",
                models: {
                  currentModelId: "acme-pro-9-high",
                  availableModels: [
                    { modelId: "acme-pro-9-high", name: "Acme Pro 9 (High)" },
                    { modelId: "acme-pro-9-xhigh", name: "Acme Pro 9 (XHigh)" },
                    { modelId: "acme-pro-9-medium", name: "Acme Pro 9 (Medium)" },
                    { modelId: "acme-pro-9-low", name: "Acme Pro 9 (Low)" },
                    { modelId: "acme-fast-2-medium", name: "Acme Fast 2 (Medium)" },
                    { modelId: "acme-fast-2-low", name: "Acme Fast 2 (Low)" },
                    { modelId: "acme-orch-neon", name: "Acme Orchestrator (Neon)" },
                    { modelId: "acme-orch", name: "Acme Orchestrator (Base)" },
                    { modelId: "acme-fixed-medium", name: "Acme Fixed (Medium)" },
                  ],
                },
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    currentValue: "acme-pro-9",
                    options: [
                      { value: "acme-pro-9", name: "Acme Pro 9" },
                      { value: "acme-fast-2", name: "Acme Fast 2" },
                      { value: "acme-orch-neon", name: "Acme Orchestrator (Neon)" },
                      { value: "acme-orch", name: "Acme Orchestrator (Base)" },
                      { value: "acme-fixed-medium", name: "Acme Fixed (Medium)" },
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
              };
            }

            return {
              sessionId: "probe-sess-2",
              models: {
                currentModelId: "acme-next-10-medium",
                availableModels: [
                  { modelId: "acme-next-10-medium", name: "Acme Next 10 (Medium)" },
                  { modelId: "acme-next-10-high", name: "Acme Next 10 (High)" },
                ],
              },
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "acme-next-10",
                  options: [{ value: "acme-next-10", name: "Acme Next 10" }],
                },
                {
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "medium",
                  options: [
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                },
              ],
            };
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    assert.equal(typeof agentType.models, "function", "Harness must register models(agent)");

    const defaultAgent = createFakeAgent(agentType.defaults().config);
    const discovered = await agentType.models!(defaultAgent);

    assert.equal(discovered.current, "acme-pro-9");
    assert.deepEqual(discovered.models, [
      {
        id: "acme-pro-9",
        label: "Acme Pro 9",
        effort: "high",
        efforts: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
      },
      {
        id: "acme-fast-2",
        label: "Acme Fast 2",
        effort: "medium",
        efforts: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
        ],
      },
      {
        id: "acme-orch-neon",
        label: "Acme Orchestrator (Neon)",
        efforts: [],
      },
      {
        id: "acme-orch",
        label: "Acme Orchestrator (Base)",
        efforts: [],
      },
      {
        id: "acme-fixed-medium",
        label: "Acme Fixed (Medium)",
        efforts: [],
      },
    ]);

    assert.equal(harness.spawns.length, 1);
    assert.deepEqual(
      harness.spawns[0].peer.requests.map((r) => r.method),
      ["initialize", "session/new", "session/close"],
    );
    assert.equal(harness.spawns[0].peer.killed, true);

    const configuredAgent = createFakeAgent({
      ...agentType.defaults().config,
      model: "acme-fast-2",
    });
    const cached = await agentType.models!(configuredAgent);
    assert.equal(cached.current, "acme-fast-2");
    assert.equal(cached.models.length, 5);
    assert.equal(harness.spawns.length, 1, "subsequent models() call must hit cache");

    probeGeneration = 2;
    await agentType.provider!.check();
    assert.equal(harness.spawns.length, 2, "provider.check() must run a fresh ACP probe");

    const refreshed = await agentType.models!(defaultAgent);
    assert.equal(harness.spawns.length, 2, "models() after provider.check() must reuse populated cache");
    assert.equal(refreshed.current, "acme-next-10");
    assert.deepEqual(refreshed.models, [
      {
        id: "acme-next-10",
        label: "Acme Next 10",
        effort: "medium",
        efforts: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ]);

    await harness.dispose();
  });

  it("falls back to parsing piped `agy models` TSV output when ACP probe fails, and degrades cleanly when both fail", async () => {
    const plugin = await loadPlugin();
    const tsvOutput = [
      "Fetching available models...",
      "beta-ultra-high\tBeta Ultra (High)",
      "beta-ultra-xhigh\tBeta Ultra (XHigh)",
      "beta-ultra-medium\tBeta Ultra (Medium)",
      "beta-ultra-low\tBeta Ultra (Low)",
      "beta-orchestrator-neon\tOrchestrator (Neon)",
      "beta-orchestrator\tOrchestrator (Carbon)",
      "beta-lite-medium\tBeta Lite (Medium)",
      "beta-lite-low\tBeta Lite (Low)",
      "solo-fixed-medium\tSolo Fixed (Medium)",
      "",
    ].join("\n");

    const harness = createFakeBuzzContext({
      commands: {
        "agy-models": tsvOutput,
      },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            throw new FakeRpcError(-32000, "Authentication required");
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const agent = createFakeAgent(agentType.defaults().config);

    const discovered = await agentType.models!(agent);
    assert.deepEqual(
      harness.runCommandCalls.map((c) => c.id),
      ["agy-models"],
    );
    assert.equal(discovered.current, "beta-ultra");
    assert.deepEqual(discovered.models, [
      {
        id: "beta-ultra",
        label: "Beta Ultra",
        effort: "high",
        efforts: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
      },
      {
        id: "beta-orchestrator-neon",
        label: "Orchestrator (Neon)",
        efforts: [],
      },
      {
        id: "beta-orchestrator",
        label: "Orchestrator (Carbon)",
        efforts: [],
      },
      {
        id: "beta-lite",
        label: "Beta Lite",
        effort: "medium",
        efforts: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
        ],
      },
      {
        id: "solo-fixed-medium",
        label: "Solo Fixed (Medium)",
        efforts: [],
      },
    ]);
    await harness.dispose();

    let modelsAvailable = false;
    const emptyHarness = createFakeBuzzContext({
      commands: {
        "agy-models": () => (modelsAvailable ? "delta-1-low\tDelta 1 (Low)\ndelta-1-high\tDelta 1 (High)\n" : null),
      },
      onSpawn: () => ({
        handlers: {
          "initialize": () => {
            throw new FakeRpcError(-32603, "spawn failed");
          },
        },
      }),
    });

    await plugin.apply(emptyHarness.ctx);
    const emptyType = emptyHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const emptyAgent = createFakeAgent(emptyType.defaults().config);

    const first = await emptyType.models!(emptyAgent);
    assert.deepEqual(first, { current: "", models: [] });

    modelsAvailable = true;
    const second = await emptyType.models!(emptyAgent);
    assert.equal(second.current, "delta-1");
    assert.equal(second.models.length, 1);
    assert.deepEqual(second.models[0].efforts, [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ]);

    await emptyHarness.dispose();
  });

  it("applies resolved model (before thought_level) from delivery overrides or agent config via session/set_config_option before session/prompt", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();
    await plugin.apply(harness.ctx);
    try {
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const t1 = createFakeDelivery(
        {
          ...agentType.defaults().config,
          model: "gemini-3.8-flash",
          effort: "low",
        },
        {
          eventId: "evt-cfg-1",
          model: "",
          effort: "",
          content: "Use agent defaults",
        },
      );
      await agentType.run!(t1.delivery);
      assert.deepEqual(await t1.workingPromises[0], { ok: true });

      const peer = harness.spawns[0].peer;
      const t1ConfigCalls = peer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(t1ConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
        ["thought_level", "low"],
      ]);

      const t1ModelIdx = peer.requests.findIndex(
        (r) => r.method === "session/set_config_option" && r.params?.configId === "model",
      );
      const t1ThoughtIdx = peer.requests.findIndex(
        (r) => r.method === "session/set_config_option" && r.params?.configId === "thought_level",
      );
      const t1PromptIdx = peer.requests.findIndex((r) => r.method === "session/prompt");
      assert.ok(t1ModelIdx >= 0 && t1ThoughtIdx > t1ModelIdx && t1PromptIdx > t1ThoughtIdx);

      const reqCountBeforeT2 = peer.requests.length;
      const t2 = createFakeDelivery(
        {
          ...agentType.defaults().config,
          model: "gemini-4-neon",
          effort: "high",
        },
        {
          eventId: "evt-cfg-2",
          model: "gemini-3.8-flash",
          effort: "medium",
          content: "Override from composer",
        },
      );
      await agentType.run!(t2.delivery);
      assert.deepEqual(await t2.workingPromises[0], { ok: true });

      const t2Requests = peer.requests.slice(reqCountBeforeT2);
      const t2ConfigCalls = t2Requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(t2ConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
        ["thought_level", "medium"],
      ]);

      const reqCountBeforeT3 = peer.requests.length;
      const t3 = createFakeDelivery(
        {
          ...agentType.defaults().config,
          model: "gemini-3.8-flash",
          effort: "xhigh",
        },
        { eventId: "evt-cfg-3", content: "Unsupported effort skips cleanly" },
      );
      await agentType.run!(t3.delivery);
      assert.deepEqual(await t3.workingPromises[0], { ok: true });

      const t3ConfigCalls = peer.requests
        .slice(reqCountBeforeT3)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(t3ConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
      ]);

      const reqCountBeforeT4 = peer.requests.length;
      const t4 = createFakeDelivery(agentType.defaults().config, {
        eventId: "evt-cfg-4",
        content: "No model or effort specified",
      });
      await agentType.run!(t4.delivery);
      assert.deepEqual(await t4.workingPromises[0], { ok: true });

      const t4ConfigCalls = peer.requests
        .slice(reqCountBeforeT4)
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(t4ConfigCalls, [["mode", "auto"]]);
    } finally {
      await harness.dispose();
    }
  });

  it("supports mise-only agy installs via agy-version-mise, agy-mise ACP probe, and agy-models-mise TSV fallback", async () => {
    const plugin = await loadPlugin();
    let failAcpProbe = false;

    const harness = createFakeBuzzContext({
      commands: {
        "agy-version": () => {
          throw new Error("spawn agy ENOENT");
        },
        "mise-version": "mise 2026.3.0\n",
        "agy-version-mise": "agy 1.7.0\n",
        "agy-models": () => {
          throw new Error("spawn agy ENOENT");
        },
        "agy-models-mise": [
          "gemini-4-pro-mise\tGemini 4 Pro (Mise)\tauto\tlow,medium,high\tmedium",
          "",
        ].join("\n"),
      },
      onSpawn: (spawnId) => {
        if (failAcpProbe) {
          throw new Error(`Probe failed for ${spawnId}`);
        }
        return {
          handlers: {
            "session/new": () => ({
              sessionId: "sess-mise-probe",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: "gemini-4-pro-mise",
                  options: [{ value: "gemini-4-pro-mise", name: "Gemini 4 Pro (Mise)" }],
                },
              ],
            }),
          },
        };
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      await agentType.provider!.check();
      assert.equal(agentType.provider!.snapshot().readiness, "ready");
      assert.equal(harness.spawns[0].id, "agy-mise");
      assert.ok(harness.runCommandCalls.some((c) => c.id === "agy-version-mise"));

      // Clear model cache via Recheck while ACP probe fails -> falls back to agy-models-mise TSV
      failAcpProbe = true;
      await agentType.provider!.check();
      const modelsResp = await agentType.models!(
        createFakeAgent(agentType.defaults().config),
      );
      assert.equal(modelsResp.models[0]?.id, "gemini-4-pro-mise");
      assert.ok(harness.runCommandCalls.some((c) => c.id === "agy-models-mise"));
    } finally {
      await harness.dispose();
    }
  });

  it("refuses permission prompts during read-only probes and flattens grouped ACP configOptions", async () => {
    const plugin = await loadPlugin();
    let probePermissionOutcome: unknown;
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const groupedConfigOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          {
            group: "gemini",
            name: "Gemini",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
          },
          {
            group: "claude",
            name: "Claude",
            options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }],
          },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        currentValue: "high",
        options: [
          {
            group: "levels",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    ];

    let spawnCount = 0;
    const harness = createFakeBuzzContext({
      commands: { "agy-version": "1.6.0\n" },
      onSpawn: () => {
        spawnCount += 1;
        const isProbe = spawnCount === 1;
        return {
          handlers: {
            "session/new": async (_params, _req, peer) => {
              if (isProbe) {
                const resp = (await peer.sendServerRequest("session/request_permission", {
                  sessionId: "sess-grouped-probe",
                  options: [
                    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
                    { optionId: "reject_once", kind: "reject_once", name: "Reject" },
                  ],
                })) as { result?: { outcome?: unknown } };
                probePermissionOutcome = resp.result?.outcome;
              }
              return {
                sessionId: isProbe ? "sess-grouped-probe" : "sess-grouped-turn",
                configOptions: groupedConfigOptions,
              };
            },
            "session/set_config_option": (params) => {
              setConfigCalls.push({
                configId: String(params.configId ?? ""),
                value: String(params.value ?? ""),
              });
              return { configOptions: groupedConfigOptions };
            },
          },
        };
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      await agentType.provider!.check();
      assert.equal(agentType.provider!.snapshot().readiness, "ready");
      assert.deepEqual(
        probePermissionOutcome,
        { outcome: "cancelled" },
        "Read-only readiness probe must refuse session/request_permission",
      );

      const models = await agentType.models!(createFakeAgent(agentType.defaults().config));
      assert.deepEqual(
        models.models.map((m) => m.id),
        ["gemini-4-neon", "gemini-4-hydrogen", "claude-sonnet-4"],
      );

      const turn = createFakeDelivery(
        { ...agentType.defaults().config, model: "claude-sonnet-4", effort: "low" },
        { eventId: "evt-grouped-1", content: "Use grouped model" },
      );
      await agentType.run!(turn.delivery);
      assert.deepEqual(await turn.workingPromises[0], { ok: true });
      assert.ok(
        setConfigCalls.some((c) => c.configId === "model" && c.value === "claude-sonnet-4"),
        "Grouped configOptions model must be applied via session/set_config_option",
      );
      assert.ok(
        setConfigCalls.some((c) => c.configId === "thought_level" && c.value === "low"),
        "Grouped configOptions thought_level must be applied via session/set_config_option",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("notifies AgentType.credentialsRenewed on successful check/focus after -32000 sign-out and detaches window focus listener on unsubscribe", async () => {
    const plugin = await loadPlugin();
    const { FakeRpcError } = await import("./helpers/fake-acp-peer.ts");
    let signedIn = false;

    const focusListeners = new Set<() => void>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, fn: () => void) => {
        if (type === "focus") focusListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === "focus") focusListeners.delete(fn);
      },
    };

    const harness = createFakeBuzzContext({
      commands: { "agy-version": "1.6.0\n" },
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            if (!signedIn) {
              throw new FakeRpcError(-32000, "Authentication required");
            }
            return {
              sessionId: "renewed-probe-1",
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

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      assert.equal(typeof agentType.credentialsRenewed, "function");
      assert.equal(
        focusListeners.size,
        0,
        "must not attach window focus listener while no signed-out turns wait",
      );

      let renewals = 0;
      const off = agentType.credentialsRenewed!(() => {
        renewals += 1;
      });
      assert.equal(
        focusListeners.size,
        1,
        "subscribing credentialsRenewed must attach window focus listener",
      );

      // Still signed out when window regains focus -> check runs, readiness is attention, no renewal fired
      for (const fn of Array.from(focusListeners)) fn();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(agentType.provider!.snapshot().readiness, "attention");
      assert.equal(renewals, 0);

      // User completes `agy acp --login` and clicks Recheck (or focuses after cooldown)
      signedIn = true;
      await agentType.provider!.check();
      assert.equal(agentType.provider!.snapshot().readiness, "ready");
      assert.equal(renewals, 1, "successful ACP check must notify credentialsRenewed");

      off();
      assert.equal(
        focusListeners.size,
        0,
        "unsubscribing credentialsRenewed must remove window focus listener",
      );
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
      await harness.dispose();
    }
  });
});
