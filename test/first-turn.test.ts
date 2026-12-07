import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AntigravityConfig } from "../src/config.ts";
import { withReferencedSkills } from "../src/prompt.ts";
import { FakeRpcError } from "./helpers/fake-acp-peer.ts";
import {
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

describe("End-to-end first Turn over ACP Bridge & Buzz MCP", () => {
  it("rejects protected-mode agents and ignores unauthorized deliveries before spawning agy or starting MCP", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();
    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    assert.equal(typeof agentType.run, "function", "Harness must register run(delivery)");

    const unauthorized = createFakeDelivery(agentType.defaults().config, {
      authorPubkey: "not-the-owner-pubkey",
      content: "Run rm -rf /",
    });
    await agentType.run!(unauthorized.delivery);

    assert.equal(unauthorized.ignoredRefusals.length, 1);
    assert.equal(harness.spawns.length, 0);
    assert.equal(harness.mcpServers.length, 0);
    assert.equal(harness.replies.length, 0);

    const protectedDelivery = createFakeDelivery(agentType.defaults().config, {
      agent: createFakeAgentHandle({ protection: { mode: "native" } }),
      content: "Hello",
    });
    await assert.rejects(
      () => Promise.resolve(agentType.run!(protectedDelivery.delivery)),
      /protected/i,
    );
    assert.equal(harness.spawns.length, 0);
    assert.equal(harness.mcpServers.length, 0);

    await harness.dispose();
  });

  it("executes a full Turn (Full access by default, opt-in --sandbox, --include-default-customizations=false, minimalPrompt) over ACP Bridge & Buzz MCP", async () => {
    const plugin = await loadPlugin();
    const seenConversations: unknown[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      harnessOverrides: {},
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Hello from " },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Antigravity!" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    const origConv = harness.ctx.agents.harness.conversation;
    const origSys = harness.ctx.agents.harness.systemPrompt;
    const origTurn = harness.ctx.agents.harness.turnPrompt;
    const origTools = harness.ctx.agents.harness.tools;
    let returnedConversation: unknown;
    (harness.ctx.agents as { harness: unknown }).harness = {
      ...harness.ctx.agents.harness,
      conversation: async (d: never, s: never) => {
        returnedConversation = await origConv(d, s);
        return returnedConversation as never;
      },
      systemPrompt: async (d: never, opts: { conversation?: unknown }) => {
        seenConversations.push(opts.conversation);
        return await origSys(d, opts as never);
      },
      turnPrompt: async (d: never, conv: unknown, opts?: never) => {
        seenConversations.push(conv);
        return await origTurn(d, conv as never, opts);
      },
      tools: (a: never, conv?: unknown, opts?: never) => {
        seenConversations.push(conv);
        return origTools(a, conv as never, opts);
      },
    };

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

    // 1. Default Turn: Full access (no --sandbox), default customizations included, standard systemPrompt
    const tracker = createFakeDelivery(
      {
        ...agentType.defaults().config,
        workspace: "~/projects/demo",
        instructions: "Be concise.",
      },
      { content: "Say hello" },
    );

    await agentType.run!(tracker.delivery);

    assert.equal(tracker.workingPromises.length, 1, "run() must hand off via workingUntil");
    assert.equal(tracker.acceptedCount, 1, "run() must call delivery.accepted() before prompt");

    const outcome = await tracker.workingPromises[0];
    assert.deepEqual(outcome, { ok: true });

    assert.equal(harness.spawns.length, 1);
    const spawn = harness.spawns[0];
    assert.equal(spawn.id, "agy");
    assert.deepEqual(spawn.options.args, [], "Default Full access must omit --sandbox");
    assert.equal(spawn.options.cwd, "/Users/alice/projects/demo");
    assert.equal(spawn.options.env?.BUZZ_PRIVATE_KEY, null);
    assert.equal(spawn.options.env?.BUZZ_AUTH_TAG, null);
    assert.equal(spawn.options.env?.BUZZ_RELAY_URL, null);
    assert.equal("GEMINI_API_KEY" in (spawn.options.env ?? {}), false);

    const methods = spawn.peer.requests.map((r) => r.method);
    assert.deepEqual(methods, [
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/prompt",
      "session/close",
    ]);

    const newReq = spawn.peer.requests.find((r) => r.method === "session/new")!;
    assert.equal(newReq.params?.cwd, "/Users/alice/projects/demo");
    const mcpServers = newReq.params?.mcpServers as Array<Record<string, unknown>>;
    assert.equal(mcpServers.length, 1);
    assert.equal(mcpServers[0].type, "http");
    assert.equal(mcpServers[0].name, "buzz");
    assert.equal(mcpServers[0].url, harness.mcpServers[0].url);
    assert.deepEqual(mcpServers[0].headers, harness.mcpServers[0].headers);

    const meta = newReq.params?._meta as {
      antigravity?: { systemPrompt?: { append?: string } };
    };
    assert.match(meta?.antigravity?.systemPrompt?.append ?? "", /Be concise\./);

    const modeReq = spawn.peer.requests.find((r) => r.method === "session/set_config_option")!;
    assert.equal(modeReq.params?.configId, "mode");
    assert.equal(modeReq.params?.value, "auto");

    const promptReq = spawn.peer.requests.find((r) => r.method === "session/prompt")!;
    const promptBlocks = promptReq.params?.prompt as Array<{ type: string; text: string }>;
    assert.deepEqual(promptBlocks, [{ type: "text", text: "Say hello" }]);

    assert.ok(returnedConversation);
    for (const conv of seenConversations) {
      assert.equal(conv, returnedConversation);
    }

    assert.equal(harness.replies.length, 1);
    assert.equal(harness.replies[0].conversation, returnedConversation);
    assert.equal(harness.replies[0].text, "Hello from Antigravity!");

    assert.equal(harness.mcpServers.length, 1);
    assert.equal(harness.mcpServers[0].closed, true);
    assert.equal(spawn.peer.killed, false);

    // 2. Opt-in sandbox: true + includeDefaultCustomizations: false + minimalPrompt: true
    const isolated = createFakeDelivery(
      {
        ...agentType.defaults().config,
        workspace: "~/projects/demo",
        sandbox: true,
        includeDefaultCustomizations: false,
        minimalPrompt: true,
        instructions: "",
      },
      { content: "Run isolated" },
    );
    await agentType.run!(isolated.delivery);
    assert.deepEqual(await isolated.workingPromises[0], { ok: true });

    assert.equal(spawn.peer.killed, true, "prior front process must be recycled when flags change");
    assert.equal(harness.spawns.length, 2);
    assert.deepEqual(harness.spawns[1].options.args, [
      "--sandbox",
      "--include-default-customizations=false",
    ]);
    assert.equal(harness.spawns[1].options.env?.BUZZ_PRIVATE_KEY, null);

    const isolatedNew = harness.spawns[1].peer.requests.find((r) => r.method === "session/new")!;
    const isolatedMeta = isolatedNew.params?._meta as {
      antigravity?: { systemPrompt?: { append?: string } };
    };
    const minimalSystemText = isolatedMeta?.antigravity?.systemPrompt?.append ?? "";
    assert.match(minimalSystemText, /<identity>/);
    assert.match(minimalSystemText, /<workspace>/);
    assert.match(minimalSystemText, /<buzz-runtime>/);
    assert.match(minimalSystemText, /AGENTS\.md/);
    assert.equal(/System prompt for/.test(minimalSystemText), false);
    assert.equal(/<agent-instructions>/.test(minimalSystemText), false);

    await harness.dispose();
  });

  it("rejects initialize without mcpCapabilities.http and restores prompt + closes MCP server", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        autoInitializeCapabilities: {
          mcpCapabilities: { http: false },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tracker = createFakeDelivery(agentType.defaults().config, { content: "Hi" });

    await assert.rejects(
      () => Promise.resolve(agentType.run!(tracker.delivery)),
      /HTTP MCP/i,
    );

    assert.equal(tracker.acceptedCount, 0);
    assert.equal(tracker.workingPromises.length, 0);
    assert.equal(harness.restoredPrompts.length, 1, "must restore prompt on pre-handoff failure");
    assert.equal(harness.mcpServers.length, 1);
    assert.equal(harness.mcpServers[0].closed, true);
    assert.equal(harness.spawns.length, 1);
    assert.equal(harness.spawns[0].peer.killed, true);

    await harness.dispose();
  });

  it("falls back to a turn-1 system block when _meta is rejected by session/new, without masking -32000 auth errors", async () => {
    const plugin = await loadPlugin();
    let newCalls = 0;

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/new": (params) => {
            newCalls += 1;
            if ("_meta" in params) {
              throw new FakeRpcError(-32602, "Invalid params: _meta not supported");
            }
            return {
              sessionId: "fallback-session-1",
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

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tracker = createFakeDelivery(
      { ...agentType.defaults().config, instructions: "Special rule XYZ" },
      { content: "Do the task" },
    );

    await agentType.run!(tracker.delivery);
    assert.deepEqual(await tracker.workingPromises[0], { ok: true });

    assert.equal(newCalls, 2);
    const promptReq = harness.spawns[0].peer.requests.find((r) => r.method === "session/prompt")!;
    const blocks = promptReq.params?.prompt as Array<{ type: string; text: string }>;
    assert.equal(blocks.length, 1);
    assert.match(blocks[0].text, /Special rule XYZ/);
    assert.match(blocks[0].text, /Do the task/);

    await harness.dispose();

    let authNewCalls = 0;
    const authHarness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/new": () => {
            authNewCalls += 1;
            throw new FakeRpcError(-32000, "Authentication required");
          },
        },
      }),
    });
    await plugin.apply(authHarness.ctx);
    const authType = authHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const authTracker = createFakeDelivery(authType.defaults().config, { content: "Hi" });

    await assert.rejects(
      () => Promise.resolve(authType.run!(authTracker.delivery)),
      /Authentication required/,
    );
    assert.equal(authNewCalls, 1);
    assert.equal(authHarness.restoredPrompts.length, 1);
    assert.equal(authHarness.mcpServers[0].closed, true);

    await authHarness.dispose();
  });

  it("answers incoming session/request_permission requests programmatically (allow_once else allow_always else cancelled)", async () => {
    const plugin = await loadPlugin();
    const permissionResults: unknown[] = [];

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);

            const r1 = await peer.sendServerRequest("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tc-1", name: "mcp_buzz_send", title: "Run mcp_buzz_send" },
              options: [
                { optionId: "opt_once", kind: "allow_once", name: "Allow once" },
                { optionId: "opt_always", kind: "allow_always", name: "Allow always" },
                { optionId: "opt_reject", kind: "reject_once", name: "Reject" },
              ],
            });
            permissionResults.push(r1);

            const r2 = await peer.sendServerRequest("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tc-2", name: "read_file" },
              options: [
                { optionId: "opt_always_only", kind: "allow_always" },
                { optionId: "opt_reject", kind: "reject_once" },
              ],
            });
            permissionResults.push(r2);

            const r3 = await peer.sendServerRequest("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tc-3", name: "blocked_tool" },
              options: [{ optionId: "opt_reject", kind: "reject_once" }],
            });
            permissionResults.push(r3);

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tracker = createFakeDelivery(agentType.defaults().config, { content: "Check permissions" });

    await agentType.run!(tracker.delivery);
    assert.deepEqual(await tracker.workingPromises[0], { ok: true });

    assert.equal(permissionResults.length, 3);
    assert.deepEqual((permissionResults[0] as { result: unknown }).result, {
      outcome: { outcome: "selected", optionId: "opt_once" },
    });
    assert.deepEqual((permissionResults[1] as { result: unknown }).result, {
      outcome: { outcome: "selected", optionId: "opt_always_only" },
    });
    assert.deepEqual((permissionResults[2] as { result: unknown }).result, {
      outcome: { outcome: "cancelled" },
    });

    await harness.dispose();
  });

  it("streams deduplicated delivery.step updates and Solo chat delivery.named from ACP session/update", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            const sessionId = String(params.sessionId);

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Let me check..." },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "more thinking" },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "tc-read",
              name: "read_file",
              status: "in_progress",
              rawInput: { file_path: "/Users/alice/repo/src/index.ts" },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-read",
              name: "read_file",
              status: "in_progress",
              rawInput: { file_path: "/Users/alice/repo/src/index.ts" },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-read",
              name: "read_file",
              status: "completed",
              rawInput: { file_path: "/Users/alice/repo/src/index.ts" },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "tc-cmd",
              title: "Run run_command",
              status: "in_progress",
              rawInput: { command: "pnpm test" },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "tc-buzz",
              name: "mcp_buzz_send",
              title: "Run mcp_buzz_send",
              status: "in_progress",
              rawInput: { text: "hello", toolSummary: "Send greeting to Buzz" },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "session_info_update",
              title: "Check Index Module",
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "session_info_update",
              title: "Renamed Later",
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "All " },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "good!" },
            });

            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tracker = createFakeDelivery(agentType.defaults().config, { content: "Inspect index" });

    await agentType.run!(tracker.delivery);
    assert.deepEqual(await tracker.workingPromises[0], { ok: true });

    assert.deepEqual(tracker.steps, [
      { tool: "thinking", target: undefined },
      { tool: "read_file", target: "index.ts" },
      { tool: "run_command", target: "pnpm test" },
      { tool: "send", target: "Send greeting to Buzz", origin: "buzz" },
      { tool: "writing reply", target: undefined },
    ]);
    assert.deepEqual(tracker.actions, [
      { eventId: "tc-read" },
      { eventId: "tc-cmd" },
      { eventId: "tc-buzz" },
    ]);
    assert.deepEqual(tracker.namedTitles, ["Check Index Module"]);

    await harness.dispose();
  });

  it("suppresses kit.reply when an answering Buzz MCP tool succeeds, falls back on non-answering or failed tools, and returns undefined on MCP notifications", async () => {
    const plugin = await loadPlugin();

    for (const toolName of ["send", "reply_in_subthread", "edit", "react"]) {
      let notifReply: unknown = "NOT_CALLED";
      let activeMcpUrl = "";

      const harness = createFakeBuzzContext({
        mcpToolHandler: async (message) => {
          const rpc = message as { id?: unknown; method?: string };
          if (rpc.id === undefined || rpc.id === null) {
            return { jsonrpc: "2.0", id: 0, result: {} };
          }
          if (rpc.method === "tools/call") {
            return {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: "sent" }] },
            };
          }
          return { jsonrpc: "2.0", id: rpc.id, result: {} };
        },
        onSpawn: () => ({
          handlers: {
            "session/new": (params) => {
              const servers = params.mcpServers as Array<{ url: string }>;
              activeMcpUrl = servers[0].url;
              return {
                sessionId: `sess-${toolName}`,
                configOptions: [],
              };
            },
            "session/prompt": async (params, _req, peer) => {
              const sessionId = String(params.sessionId);
              notifReply = await harness.invokeMcp(activeMcpUrl, {
                jsonrpc: "2.0",
                method: "notifications/initialized",
                params: {},
              });
              await harness.invokeMcp(activeMcpUrl, {
                jsonrpc: "2.0",
                id: 42,
                method: "tools/call",
                params: { name: toolName, arguments: { text: "posted via mcp" } },
              });
              peer.emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done." },
              });
              return { stopReason: "end_turn" };
            },
          },
        }),
      });

      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const tracker = createFakeDelivery(agentType.defaults().config, { content: `Use ${toolName}` });

      await agentType.run!(tracker.delivery);
      assert.deepEqual(await tracker.workingPromises[0], { ok: true });

      assert.equal(notifReply, undefined, "MCP notification must return undefined");
      assert.equal(
        harness.replies.length,
        0,
        `kit.reply must not be called after successful Buzz tool "${toolName}"`,
      );
      await harness.dispose();
    }

    let fallbackMcpUrl = "";
    const fallbackHarness = createFakeBuzzContext({
      mcpToolHandler: async (message) => {
        const rpc = message as { id?: unknown; method?: string; params?: { name?: string } };
        if (rpc.id === undefined || rpc.id === null) return undefined;
        if (rpc.method === "tools/call" && rpc.params?.name === "read") {
          return { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "messages" }] } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "send") {
          return { jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "denied" }] } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "react") {
          return { jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "boom" } };
        }
        return { jsonrpc: "2.0", id: rpc.id, result: {} };
      },
      onSpawn: () => ({
        handlers: {
          "session/new": (params) => {
            const servers = params.mcpServers as Array<{ url: string }>;
            fallbackMcpUrl = servers[0].url;
            return { sessionId: "sess-fallback", configOptions: [] };
          },
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            await fallbackHarness.invokeMcp(fallbackMcpUrl, {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "read", arguments: {} },
            });
            await fallbackHarness.invokeMcp(fallbackMcpUrl, {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "send", arguments: { text: "fail" } },
            });
            await fallbackHarness.invokeMcp(fallbackMcpUrl, {
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "react", arguments: { emoji: "+" } },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Fallback response text" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    await plugin.apply(fallbackHarness.ctx);
    const fallbackType = fallbackHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const fallbackTracker = createFakeDelivery(fallbackType.defaults().config, { content: "Respond" });

    await fallbackType.run!(fallbackTracker.delivery);
    assert.deepEqual(await fallbackTracker.workingPromises[0], { ok: true });

    assert.equal(fallbackHarness.replies.length, 1);
    assert.equal(fallbackHarness.replies[0].text, "Fallback response text");
    await fallbackHarness.dispose();
  });

  it("wires delivery.interruptible to ACP session/cancel, settles stopped without reply, and always tears down session + MCP", async () => {
    const plugin = await loadPlugin();
    let resolvePrompt!: (value: unknown) => void;
    let promptStarted!: () => void;
    const promptStartedPromise = new Promise<void>((r) => {
      promptStarted = r;
    });

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Partial text before stop" },
            });
            promptStarted();
            return new Promise((resolve) => {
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

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tracker = createFakeDelivery(agentType.defaults().config, { content: "Long task" });

    await agentType.run!(tracker.delivery);
    await promptStartedPromise;

    assert.equal(tracker.interruptCallbacks.length, 1);
    await tracker.interruptCallbacks[0]();

    const outcome = await tracker.workingPromises[0];
    assert.deepEqual(outcome, { ok: true, stopped: true });

    const cancelNotif = harness.spawns[0].peer.notifications.find((n) => n.method === "session/cancel");
    assert.ok(cancelNotif, "must send ACP session/cancel notification");
    assert.equal(cancelNotif.params?.sessionId, "fake-session-1");

    assert.equal(harness.replies.length, 0, "stopped Turn must not post fallback reply");
    assert.ok(
      harness.spawns[0].peer.requests.some((r) => r.method === "session/close"),
      "must still send session/close in finally",
    );
    assert.equal(harness.mcpServers[0].closed, true, "must still close MCP server in finally");

    await harness.dispose();
  });

  it("restores prompt and cleans up when delivery becomes non-current before handoff or session/prompt errors", async () => {
    const plugin = await loadPlugin();

    let trackerRef!: ReturnType<typeof createFakeDelivery<AntigravityConfig>>;
    const staleHarness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/set_config_option": () => {
            trackerRef.setCurrent(false);
            return { configOptions: [] };
          },
        },
      }),
    });

    await plugin.apply(staleHarness.ctx);
    const staleType = staleHarness.getRegisteredType<AntigravityConfig>("antigravity");
    trackerRef = createFakeDelivery(staleType.defaults().config, { content: "Stale wake" });

    await staleType.run!(trackerRef.delivery);

    assert.equal(trackerRef.acceptedCount, 0);
    assert.equal(trackerRef.workingPromises.length, 0);
    assert.equal(trackerRef.ignoredRefusals.length, 1);
    assert.equal(staleHarness.restoredPrompts.length, 1);
    assert.equal(staleHarness.mcpServers[0].closed, true);
    assert.ok(staleHarness.spawns[0].peer.requests.some((r) => r.method === "session/close"));
    assert.equal(
      staleHarness.spawns[0].peer.requests.some((r) => r.method === "session/prompt"),
      false,
    );
    await staleHarness.dispose();

    const errHarness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": () => {
            throw new FakeRpcError(-32603, "Upstream model error");
          },
        },
      }),
    });

    await plugin.apply(errHarness.ctx);
    const errType = errHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const errTracker = createFakeDelivery(errType.defaults().config, { content: "Trigger error" });

    await errType.run!(errTracker.delivery);
    const errOutcome = (await errTracker.workingPromises[0]) as { ok: boolean; error?: string };
    assert.equal(errOutcome.ok, false);
    assert.match(errOutcome.error ?? "", /Upstream model error/);
    assert.equal(errHarness.replies.length, 0);
    assert.equal(errHarness.mcpServers[0].closed, true);
    assert.ok(errHarness.spawns[0].peer.requests.some((r) => r.method === "session/close"));

    await errHarness.dispose();
  });

  it("reuses warm front process across Turns, shuts it down after idle timeout, and cleans up everything on ctx.effect unload", async (t) => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext();

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const t1 = createFakeDelivery(agentType.defaults().config, { content: "First" });
      await agentType.run!(t1.delivery);
      assert.deepEqual(await t1.workingPromises[0], { ok: true });
      assert.equal(harness.spawns.length, 1);
      assert.equal(harness.spawns[0].peer.killed, false);

      t.mock.timers.tick(14 * 60_000);
      assert.equal(harness.spawns[0].peer.killed, false);

      const t2 = createFakeDelivery(agentType.defaults().config, { content: "Second" });
      await agentType.run!(t2.delivery);
      assert.deepEqual(await t2.workingPromises[0], { ok: true });
      assert.equal(harness.spawns.length, 1, "must reuse warm front process");
      assert.equal(harness.mcpServers.length, 2);
      assert.equal(harness.mcpServers[0].closed, true);
      assert.equal(harness.mcpServers[1].closed, true);

      t.mock.timers.tick(14 * 60_000);
      assert.equal(harness.spawns[0].peer.killed, false);

      t.mock.timers.tick(60_000);
      await Promise.resolve();
      assert.equal(harness.spawns[0].peer.killed, true, "idle front process must shut down after 15 min");

      let promptStarted!: () => void;
      const promptStartedPromise = new Promise<void>((r) => {
        promptStarted = r;
      });
      const unloadHarness = createFakeBuzzContext({
        onSpawn: () => ({
          handlers: {
            "session/prompt": () => {
              promptStarted();
              return new Promise(() => {});
            },
          },
        }),
      });
      await plugin.apply(unloadHarness.ctx);
      const unloadType = unloadHarness.getRegisteredType<AntigravityConfig>("antigravity");
      const t3 = createFakeDelivery(unloadType.defaults().config, { content: "In-flight on unload" });

      await unloadType.run!(t3.delivery);
      await promptStartedPromise;

      assert.equal(unloadHarness.spawns.length, 1);
      assert.equal(unloadHarness.spawns[0].peer.killed, false);
      assert.equal(unloadHarness.mcpServers[0].closed, false);

      await unloadHarness.dispose();

      assert.ok(
        unloadHarness.spawns[0].peer.notifications.some((n) => n.method === "session/cancel"),
        "plugin unload must cancel active session",
      );
      assert.equal(unloadHarness.mcpServers[0].closed, true, "plugin unload must close active MCP server");
      assert.equal(unloadHarness.spawns[0].peer.killed, true, "plugin unload must kill active front process");
      assert.deepEqual(await t3.workingPromises[0], { ok: true, stopped: true });

      await harness.dispose();
    } finally {
      t.mock.timers.reset();
    }
  });

  it("enforces 60s timeout on hung lifecycle RPCs (with stderr tail) while allowing long-running session/prompt Turns", async (t) => {
    const plugin = await loadPlugin();
    t.mock.timers.enable({ apis: ["setTimeout"] });

    try {
      let notifySessionNewReceived!: () => void;
      const sessionNewReceived = new Promise<void>((r) => {
        notifySessionNewReceived = r;
      });
      const hungHarness = createFakeBuzzContext({
        onSpawn: () => ({
          handlers: {
            "session/new": (_params, _req, peer) => {
              peer.emitStderr("fatal: backend stuck waiting for keyring\n");
              notifySessionNewReceived();
              return new Promise(() => {});
            },
          },
        }),
      });
      await plugin.apply(hungHarness.ctx);
      const hungType = hungHarness.getRegisteredType<AntigravityConfig>("antigravity");
      const hungTracker = createFakeDelivery(hungType.defaults().config, { content: "Hang test" });

      const runPromise = Promise.resolve(hungType.run!(hungTracker.delivery));
      await sessionNewReceived;

      t.mock.timers.tick(60_000);
      await assert.rejects(
        () => runPromise,
        /timed out after 60000ms.*backend stuck waiting for keyring/i,
      );
      assert.equal(hungHarness.restoredPrompts.length, 1);
      assert.equal(hungHarness.mcpServers[0].closed, true);
      assert.equal(hungHarness.spawns[0].peer.killed, true);
      await hungHarness.dispose();

      let finishLongPrompt!: (value: unknown) => void;
      const longHarness = createFakeBuzzContext({
        onSpawn: () => ({
          handlers: {
            "session/prompt": (params, _req, peer) =>
              new Promise((resolve) => {
                finishLongPrompt = (val) => {
                  peer.emitSessionUpdate(String(params.sessionId), {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Finished long run" },
                  });
                  resolve(val);
                };
              }),
          },
        }),
      });
      await plugin.apply(longHarness.ctx);
      const longType = longHarness.getRegisteredType<AntigravityConfig>("antigravity");
      const longTracker = createFakeDelivery(
        { ...longType.defaults().config, model: "gemini-3.8-flash", effort: "low" },
        { content: "Run for 10 minutes" },
      );

      await longType.run!(longTracker.delivery);

      t.mock.timers.tick(10 * 60_000);
      assert.equal(longHarness.spawns[0].peer.killed, false);

      finishLongPrompt({ stopReason: "end_turn" });
      assert.deepEqual(await longTracker.workingPromises[0], { ok: true });
      assert.equal(longHarness.replies[0].text, "Finished long run");

      const configReqs = longHarness.spawns[0].peer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => ({ configId: r.params?.configId, value: r.params?.value }));
      assert.deepEqual(configReqs, [
        { configId: "mode", value: "auto" },
        { configId: "model", value: "gemini-3.8-flash" },
        { configId: "thought_level", value: "low" },
      ]);

      assert.equal(longHarness.spawns[0].peer.killed, false);
      await longType.retire!("agent-1");
      assert.equal(longHarness.spawns[0].peer.killed, true);

      await longHarness.dispose();
    } finally {
      t.mock.timers.reset();
    }
  });

  it("spawns agy-mise in target cwd and caches mise-version when mise exists", async () => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      commands: {
        "mise-version": "2026.11.14 macos-arm64\n",
      },
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            peer.emitSessionUpdate(String(params.sessionId), {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Mise run complete" },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");

      const first = createFakeDelivery(
        {
          ...agentType.defaults().config,
          workspace: "~/projects/alpha",
          sandbox: true,
          includeDefaultCustomizations: false,
        },
        {
          agent: createFakeAgentHandle({ key: "agent-mise-1", name: "Alpha" }),
          channelId: "chan-mise-1",
          eventId: "evt-mise-1",
          content: "First turn",
        },
      );
      await agentType.run!(first.delivery);
      assert.deepEqual(await first.workingPromises[0], { ok: true });

      assert.equal(harness.spawns.length, 1);
      assert.equal(harness.spawns[0].id, "agy-mise");
      assert.equal(harness.spawns[0].options.cwd, "/Users/alice/projects/alpha");
      assert.deepEqual(harness.spawns[0].options.args, [
        "--sandbox",
        "--include-default-customizations=false",
      ]);

      const second = createFakeDelivery(
        {
          ...agentType.defaults().config,
          workspace: "~/projects/beta",
          sandbox: false,
        },
        {
          agent: createFakeAgentHandle({ key: "agent-mise-2", name: "Beta" }),
          channelId: "chan-mise-2",
          eventId: "evt-mise-2",
          content: "Second turn",
        },
      );
      await agentType.run!(second.delivery);
      assert.deepEqual(await second.workingPromises[0], { ok: true });

      assert.equal(harness.spawns.length, 2);
      assert.equal(harness.spawns[1].id, "agy-mise");
      assert.equal(harness.spawns[1].options.cwd, "/Users/alice/projects/beta");
      assert.equal(
        harness.runCommandCalls.filter((c) => c.id === "mise-version").length,
        1,
        "mise-version probe must be cached per Host across spawns",
      );
    } finally {
      await harness.dispose();
    }
  });

  it("spawns agy directly in target cwd when mise-version is absent or throws", async () => {
    const plugin = await loadPlugin();

    for (const miseCmd of [
      null,
      async () => {
        throw new Error("mise binary not found");
      },
    ]) {
      const harness = createFakeBuzzContext({
        homeDir: "/Users/alice",
        commands: {
          "mise-version": miseCmd,
        },
        onSpawn: () => ({
          handlers: {
            "session/prompt": (params, _req, peer) => {
              peer.emitSessionUpdate(String(params.sessionId), {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Direct run complete" },
              });
              return { stopReason: "end_turn" };
            },
          },
        }),
      });

      try {
        await plugin.apply(harness.ctx);
        const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
        const tracked = createFakeDelivery(
          { ...agentType.defaults().config, workspace: "~/projects/direct" },
          { content: "Direct turn" },
        );
        await agentType.run!(tracked.delivery);
        assert.deepEqual(await tracked.workingPromises[0], { ok: true });

        assert.equal(harness.spawns.length, 1);
        assert.equal(harness.spawns[0].id, "agy");
        assert.equal(harness.spawns[0].options.cwd, "/Users/alice/projects/direct");
      } finally {
        await harness.dispose();
      }
    }
  });

  it("falls back to spawning agy directly if spawning agy-mise throws", async () => {
    const plugin = await loadPlugin();
    const spawnAttempts: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      commands: {
        "mise-version": "2026.11.14 macos-arm64\n",
      },
      onSpawn: (id) => {
        spawnAttempts.push(id);
        if (id === "agy-mise") {
          throw new Error("failed to launch mise");
        }
        return {
          handlers: {
            "session/prompt": (params, _req, peer) => {
              peer.emitSessionUpdate(String(params.sessionId), {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Fallback run complete" },
              });
              return { stopReason: "end_turn" };
            },
          },
        };
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const tracked = createFakeDelivery(
        { ...agentType.defaults().config, workspace: "~/projects/fallback" },
        { content: "Fallback turn" },
      );
      await agentType.run!(tracked.delivery);
      assert.deepEqual(await tracked.workingPromises[0], { ok: true });

      assert.deepEqual(spawnAttempts, ["agy-mise", "agy"]);
      assert.equal(harness.spawns.length, 1);
      assert.equal(harness.spawns[0].id, "agy");
      assert.equal(harness.spawns[0].options.cwd, "/Users/alice/projects/fallback");
      assert.equal(harness.replies[0].text, "Fallback run complete");
    } finally {
      await harness.dispose();
    }
  });

  it("tracks live usage_update contextTokens on Buzz MCP tools + saved bindings, renders owner /skill chips, and resolves Delivery.route", async () => {
    const plugin = await loadPlugin();
    let routeCalls = 0;
    const promptsSent: string[] = [];

    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            const blocks = params.prompt as Array<{ type: string; text?: string }>;
            promptsSent.push(blocks.map((b) => b.text ?? "").join(""));
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "usage_update",
              used: 14_250,
              size: 200_000,
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Routed answer" },
            });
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
        model: "route:balanced",
        effort: "high",
      };
      const agentHandle = harness.ctx.agents.find("nonexistent")
        ? createFakeDelivery(cfg).delivery.agent
        : createFakeDelivery(cfg).delivery.agent;

      const ownerTokenTag = JSON.stringify([
        {
          kind: "skill",
          id: "~/.agents/skills/my-skill/SKILL.md",
          label: "my-skill",
          target: agentHandle.pubkey,
        },
        {
          kind: "skill",
          id: "~/.agents/skills/other-agent/SKILL.md",
          label: "other-skill",
          target: "z".repeat(64),
        },
      ]);

      const tracked = createFakeDelivery(cfg, {
        agent: agentHandle,
        trigger: {
          type: "mention",
          event: {
            id: "evt-skill-route-1",
            pubkey: agentHandle.owner,
            created_at: Math.floor(Date.now() / 1000),
            kind: 1,
            tags: [
              ["e", "root-skill-1", "", "root"],
              ["buzz-tokens-v1", ownerTokenTag],
            ],
            content: "Use $my-skill",
            sig: "sig-skill",
          },
        },
        route: async () => {
          routeCalls += 1;
          return { model: "gemini-3.8-flash", effort: "low" };
        },
      });

      await agentType.run!(tracked.delivery);
      assert.deepEqual(await tracked.workingPromises[0], { ok: true });

      assert.equal(routeCalls, 1);
      const toolsOpts = harness.toolsOptionsCalls[0];
      assert.ok(toolsOpts?.contextTokens);
      assert.equal(toolsOpts.contextTokens(), 14_250);

      assert.ok(promptsSent[0].includes("<referenced-skills>"));
      assert.ok(promptsSent[0].includes("my-skill/SKILL.md"));
      assert.ok(!promptsSent[0].includes("other-agent/SKILL.md"));

      const peer = harness.spawns[0].peer;
      const setConfigCalls = peer.requests
        .filter((r) => r.method === "session/set_config_option")
        .map((r) => [r.params?.configId, r.params?.value]);
      assert.deepEqual(setConfigCalls, [
        ["mode", "auto"],
        ["model", "gemini-3.8-flash"],
        ["thought_level", "low"],
      ]);

      const stored = JSON.parse(
        harness.storageData.get("com.iloveitaly.antigravity.sessions.v1:agent-1") ?? "{}",
      ) as Record<string, { contextTokens?: number; model?: string }>;
      assert.equal(stored["chan-1/root-skill-1"]?.contextTokens, 14_250);
      assert.equal(stored["chan-1/root-skill-1"]?.model, undefined);

      // Non-owner skill chips and malformed tags must be ignored by withReferencedSkills
      const stranger = createFakeDelivery(
        { ...agentType.defaults().config },
        {
          agent: agentHandle,
          trigger: {
            type: "mention",
            event: {
              id: "evt-skill-stranger",
              pubkey: "stranger-pubkey",
              created_at: Math.floor(Date.now() / 1000),
              kind: 1,
              tags: [["buzz-tokens-v1", ownerTokenTag]],
              content: "Hello",
              sig: "sig-s",
            },
          },
        },
      );
      assert.equal(withReferencedSkills("Base prompt", stranger.delivery), "Base prompt");

      const malformedOwner = createFakeDelivery(
        { ...agentType.defaults().config },
        {
          agent: agentHandle,
          trigger: {
            type: "mention",
            event: {
              id: "evt-skill-bad-json",
              pubkey: agentHandle.owner,
              created_at: Math.floor(Date.now() / 1000),
              kind: 1,
              tags: [["buzz-tokens-v1", "{not-json"]],
              content: "Hello",
              sig: "sig-bad",
            },
          },
        },
      );
      assert.equal(
        withReferencedSkills("Base prompt", malformedOwner.delivery),
        "Base prompt",
      );
    } finally {
      await harness.dispose();
    }
  });
});
