import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AgentType,
  AgentViewProps,
  Transcript,
  TranscriptProps,
  TranscriptTurn,
} from "@buzz/author";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgent,
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
  type FakeVNode,
} from "./helpers/fake-buzz-ctx.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

const TRANSCRIPT_PREFIX = "com.iloveitaly.antigravity.transcript.v1:";

function renderActivityTranscriptProps(
  agentType: AgentType<AntigravityConfig>,
  agent: ReturnType<typeof createFakeAgent<AntigravityConfig>>,
): TranscriptProps<Transcript> {
  const tab = agentType.tabs?.find((t) => t.role === "activity");
  assert.ok(tab, "Harness must register an Activity tab with role: 'activity'");
  const ActivityTab = tab.component as (props: Record<string, unknown>) => unknown;
  const vnode = ActivityTab({
    agent,
    save: async () => {},
  }) as FakeVNode;
  assert.equal(vnode.$$type, "fake-element");
  assert.equal(typeof vnode.type, "function", "Activity tab must render ctx.agents.ui.Transcript");
  return vnode.props as unknown as TranscriptProps<Transcript>;
}

describe("Live Activity Transcript Recording & Viewer", () => {
  it("records a structured TranscriptTurn from ACP session/update notifications and persists it to ctx.agents.storage", async (t) => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Let me inspect " },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "the repository." },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "plan",
              entries: [
                { content: "Read app.ts", status: "in_progress" },
                { content: "Apply fix", status: "pending" },
              ],
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call-edit-1",
              name: "edit_file",
              title: "Edit src/app.ts",
              kind: "edit",
              status: "in_progress",
              rawInput: { path: "src/app.ts", summary: "Fix greeting" },
              locations: [{ path: "src/app.ts", line: 12 }],
            });

            await peer.sendServerRequest("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "call-edit-1", title: "Edit src/app.ts" },
              options: [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
              ],
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-edit-1",
              status: "completed",
              content: [
                {
                  type: "diff",
                  path: "src/app.ts",
                  oldText: "const msg = 'hi';",
                  newText: "const msg = 'hello';",
                },
                {
                  type: "content",
                  content: { type: "text", text: "Updated src/app.ts successfully." },
                },
              ],
              rawOutput: { ok: true },
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "usage_update",
              used: 12345,
              size: 1048576,
            });

            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "I updated " },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "src/app.ts." },
            });

            return { stopReason: "end_turn" };
          },
        },
      }),
    });

    t.after(async () => {
      await harness.dispose();
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const config = {
      ...agentType.defaults().config,
      model: "gemini-4-neon",
      effort: "high",
    };

    const tracker = createFakeDelivery(config, {
      channelId: "chan-dev",
      rootId: "root-42",
      eventId: "evt-99",
      content: "Fix the greeting in src/app.ts",
    });

    await agentType.run!(tracker.delivery);
    assert.equal(tracker.workingPromises.length, 1);
    const doneResult = await tracker.workingPromises[0];
    assert.deepEqual(doneResult, { ok: true });

    const agent = createFakeAgent(config, { key: tracker.delivery.agent.key });
    const transcriptProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(transcriptProps.working, false);

    const transcript = await transcriptProps.read(new AbortController().signal);
    assert.ok(transcript, "read() must return a Transcript");
    assert.equal(transcript.turns.length, 1);

    const turn: TranscriptTurn = transcript.turns[0];
    assert.equal(turn.channelId, "chan-dev");
    assert.equal(turn.threadRootId, "root-42");
    assert.equal(turn.source, "mention");
    assert.deepEqual(turn.triggeringEventIds, ["evt-99"]);
    assert.equal(turn.sessionId, "fake-session-1");
    assert.equal(turn.newSession, true);
    assert.equal(turn.partial, false);
    assert.equal(turn.outcome, "completed");
    assert.equal(turn.stopReason, "end_turn");
    assert.equal(turn.error, undefined);
    assert.ok(typeof turn.startedAt === "number" && turn.startedAt > 0);
    assert.ok(typeof turn.endedAt === "number" && turn.endedAt >= turn.startedAt);
    assert.deepEqual(turn.context, { used: 12345, size: 1048576 });

    const promptItem = turn.items.find((i) => i.type === "prompt");
    assert.ok(promptItem && promptItem.type === "prompt");
    assert.equal(promptItem.text, "Fix the greeting in src/app.ts");
    assert.equal(promptItem.steer, false);
    assert.equal(promptItem.authorPubkey, tracker.delivery.agent.owner);

    const thoughtItem = turn.items.find((i) => i.type === "thought");
    assert.ok(thoughtItem && thoughtItem.type === "thought");
    assert.equal(thoughtItem.text, "Let me inspect the repository.");

    const planItem = turn.items.find((i) => i.type === "plan");
    assert.ok(planItem && planItem.type === "plan");
    assert.deepEqual(planItem.entries, [
      { content: "Read app.ts", status: "in_progress" },
      { content: "Apply fix", status: "pending" },
    ]);

    const toolItem = turn.items.find((i) => i.type === "tool");
    assert.ok(toolItem && toolItem.type === "tool");
    assert.equal(toolItem.toolCallId, "call-edit-1");
    assert.equal(toolItem.title, "Edit src/app.ts");
    assert.equal(toolItem.kind, "edit");
    assert.equal(toolItem.status, "completed");
    assert.ok(toolItem.input.includes("src/app.ts"));
    assert.ok(toolItem.output.includes("Updated src/app.ts successfully."));
    assert.deepEqual(toolItem.diffs, [
      {
        path: "src/app.ts",
        oldText: "const msg = 'hi';",
        newText: "const msg = 'hello';",
      },
    ]);
    assert.deepEqual(toolItem.paths, ["src/app.ts"]);
    assert.ok(typeof toolItem.completedAt === "number");
    assert.deepEqual(toolItem.permission, {
      options: ["Allow once", "Allow always"],
      outcome: "allow_once",
    });

    const messageItem = turn.items.find((i) => i.type === "message");
    assert.ok(messageItem && messageItem.type === "message");
    assert.equal(messageItem.text, "I updated src/app.ts.");
    assert.equal(messageItem.posted, true);

    const storageKey = Array.from(harness.storageData.keys()).find((k) =>
      k.startsWith(TRANSCRIPT_PREFIX),
    );
    assert.ok(storageKey, `Transcript must be persisted under ${TRANSCRIPT_PREFIX}<agentKey>`);
    assert.equal(storageKey, `${TRANSCRIPT_PREFIX}${agent.key}`);

    const reloaded = createFakeBuzzContext({
      initialStorage: Object.fromEntries(harness.storageData.entries()),
    });
    t.after(async () => {
      await reloaded.dispose();
    });
    await plugin.apply(reloaded.ctx);
    const reloadedType = reloaded.getRegisteredType<AntigravityConfig>("antigravity");
    const reloadedProps = renderActivityTranscriptProps(reloadedType, agent);
    const persisted = await reloadedProps.read(new AbortController().signal);
    assert.ok(persisted);
    assert.equal(persisted.turns.length, 1);
    assert.equal(persisted.turns[0].turnId, turn.turnId);
    assert.deepEqual(persisted.turns[0].context, { used: 12345, size: 1048576 });
  });

  it("exposes live partial progress via read/readLatest with working=true while a Turn is running, and settles cleanly on completion", async (t) => {
    const plugin = await loadPlugin();
    let releasePrompt!: () => void;
    let activePeer!: import("./helpers/fake-acp-peer.ts").FakeAcpPeer;
    let activeSessionId = "";

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params, _req, peer) => {
            activePeer = peer;
            activeSessionId = String(params.sessionId);
            peer.emitSessionUpdate(activeSessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Checking files..." },
            });
            peer.emitSessionUpdate(activeSessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "live-call-1",
              name: "edit_file",
              title: "Edit src/live.ts",
              kind: "edit",
              status: "in_progress",
              rawInput: { file_path: "src/live.ts" },
            });
            return new Promise((resolve) => {
              releasePrompt = () => resolve({ stopReason: "end_turn" });
            });
          },
        },
      }),
    });
    t.after(async () => {
      await harness.dispose();
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const config = agentType.defaults().config;
    const tracker = createFakeDelivery(config, { content: "Inspect src/live.ts" });
    const agent = createFakeAgent(config, { key: tracker.delivery.agent.key });

    const idleProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(idleProps.working, false);
    assert.equal(idleProps.refreshWhileWorking, true);

    await agentType.run!(tracker.delivery);
    assert.equal(tracker.workingPromises.length, 1);

    await harness.spawns[0].peer.waitForRequest("session/prompt");

    const liveProps1 = renderActivityTranscriptProps(agentType, agent);
    assert.equal(liveProps1.working, true);
    assert.notEqual(liveProps1.readAgain, idleProps.readAgain);

    const liveTranscript1 = await liveProps1.read(new AbortController().signal);
    assert.ok(liveTranscript1);
    assert.equal(liveTranscript1.turns.length, 1);
    assert.equal(liveTranscript1.turns[0].partial, true);
    assert.equal(liveTranscript1.turns[0].outcome, undefined);
    assert.equal(liveTranscript1.turns[0].endedAt, undefined);
    assert.ok(
      liveTranscript1.turns[0].items.some(
        (i) => i.type === "thought" && i.text === "Checking files...",
      ),
    );
    assert.ok(
      liveTranscript1.turns[0].items.some(
        (i) => i.type === "tool" && i.toolCallId === "live-call-1" && i.status === "in_progress",
      ),
    );

    activePeer.emitSessionUpdate(activeSessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "live-call-1",
      status: "completed",
      content: [
        { type: "diff", path: "src/live.ts", oldText: "old", newText: "new" },
      ],
    });
    activePeer.emitSessionUpdate(activeSessionId, {
      sessionUpdate: "usage_update",
      used: 5000,
      size: 1000000,
    });

    const liveProps2 = renderActivityTranscriptProps(agentType, agent);
    assert.notEqual(liveProps2.readAgain, liveProps1.readAgain);
    assert.equal(typeof liveProps2.readLatest, "function");

    const latestTurns = await liveProps2.readLatest!(
      new AbortController().signal,
      liveTranscript1.turns,
    );
    assert.ok(latestTurns && latestTurns.length === 1);
    assert.equal(latestTurns[0].partial, true);
    assert.deepEqual(latestTurns[0].context, { used: 5000, size: 1000000 });
    const liveTool = latestTurns[0].items.find((i) => i.type === "tool");
    assert.ok(liveTool && liveTool.type === "tool");
    assert.equal(liveTool.status, "completed");
    assert.deepEqual(liveTool.diffs, [{ path: "src/live.ts", oldText: "old", newText: "new" }]);

    const oldTool = liveTranscript1.turns[0].items.find((i) => i.type === "tool");
    assert.ok(oldTool && oldTool.type === "tool");
    assert.equal(oldTool.status, "in_progress");

    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await liveProps2.read(aborted.signal), undefined);
    assert.equal(await liveProps2.readLatest!(aborted.signal, []), undefined);

    releasePrompt();
    await tracker.workingPromises[0];

    const finalProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(finalProps.working, false);
    const finalTranscript = await finalProps.read(new AbortController().signal);
    assert.ok(finalTranscript);
    assert.equal(finalTranscript.turns.length, 1);
    assert.equal(finalTranscript.turns[0].partial, false);
    assert.equal(finalTranscript.turns[0].outcome, "completed");
    assert.ok(typeof finalTranscript.turns[0].endedAt === "number");
  });

  it("records stopped Turns, error Turns, and posted Buzz MCP messages accurately", async (t) => {
    const plugin = await loadPlugin();
    let turnNumber = 0;

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": async (params, _req, peer) => {
            const sessionId = String(params.sessionId);
            turnNumber += 1;

            if (turnNumber === 1) {
              peer.emitSessionUpdate(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call-cancel-1",
                name: "run_command",
                title: "Run long command",
                kind: "execute",
                status: "in_progress",
              });
              await peer.waitForNotification("session/cancel");
              return { stopReason: "cancelled" };
            }

            if (turnNumber === 2) {
              peer.emitSessionUpdate(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call-fail-1",
                name: "read_file",
                title: "Read missing.ts",
                kind: "read",
                status: "in_progress",
              });
              throw new Error("Model quota exceeded");
            }

            const mcpUrl = harness.mcpServers[harness.mcpServers.length - 1].url;
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "call-mcp-send",
              name: "mcp_buzz_send",
              title: "Run mcp_buzz_send",
              kind: "other",
              status: "in_progress",
              rawInput: { text: "Direct reply via Buzz MCP", toolSummary: "Send reply" },
            });
            await harness.invokeMcp(mcpUrl, {
              jsonrpc: "2.0",
              id: 7,
              method: "tools/call",
              params: { name: "send", arguments: { text: "Direct reply via Buzz MCP" } },
            });
            peer.emitSessionUpdate(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-mcp-send",
              status: "completed",
              rawOutput: { ok: true },
            });
            return { stopReason: "end_turn" };
          },
        },
      }),
    });
    t.after(async () => {
      await harness.dispose();
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const config = agentType.defaults().config;
    const agent = createFakeAgent(config);

    const t1 = createFakeDelivery(config, { content: "Long running task" });
    await agentType.run!(t1.delivery);
    await harness.spawns[0].peer.waitForRequest("session/prompt");
    await t1.interruptCallbacks[0]();
    assert.deepEqual(await t1.workingPromises[0], { ok: true, stopped: true });

    const t2 = createFakeDelivery(config, { content: "Trigger error" });
    await agentType.run!(t2.delivery);
    const res2 = (await t2.workingPromises[0]) as { ok: boolean; error?: string };
    assert.equal(res2.ok, false);

    const t3 = createFakeDelivery(config, { content: "Send via MCP" });
    await agentType.run!(t3.delivery);
    assert.deepEqual(await t3.workingPromises[0], { ok: true });

    const props = renderActivityTranscriptProps(agentType, agent);
    const transcript = await props.read(new AbortController().signal);
    assert.ok(transcript);
    assert.equal(transcript.turns.length, 3);

    const stoppedTurn = transcript.turns[0];
    assert.equal(stoppedTurn.outcome, "stopped");
    assert.equal(stoppedTurn.stopReason, "cancelled");
    assert.equal(stoppedTurn.partial, false);
    const cancelledTool = stoppedTurn.items.find((i) => i.type === "tool");
    assert.ok(cancelledTool && cancelledTool.type === "tool");
    assert.equal(cancelledTool.status, "cancelled");
    assert.ok(typeof cancelledTool.completedAt === "number");

    const errorTurn = transcript.turns[1];
    assert.equal(errorTurn.outcome, "error");
    assert.match(errorTurn.error ?? "", /Model quota exceeded/);
    assert.equal(errorTurn.partial, false);
    const failedTool = errorTurn.items.find((i) => i.type === "tool");
    assert.ok(failedTool && failedTool.type === "tool");
    assert.equal(failedTool.status, "failed");
    assert.ok(typeof failedTool.completedAt === "number");

    const mcpTurn = transcript.turns[2];
    assert.equal(mcpTurn.outcome, "completed");
    assert.ok(
      mcpTurn.items.some(
        (i) => i.type === "tool" && i.toolCallId === "call-mcp-send" && i.status === "completed",
      ),
    );
    assert.ok(
      mcpTurn.items.some(
        (i) =>
          i.type === "message" &&
          i.text === "Direct reply via Buzz MCP" &&
          i.posted === true,
      ),
    );
  });

  it("caps persisted transcripts at a 50-turn ring buffer per agent, handles concurrent turns safely, recovers from corrupt storage, and cleans up on retire", async (t) => {
    const plugin = await loadPlugin();
    const harness = createFakeBuzzContext({
      initialStorage: {
        [`${TRANSCRIPT_PREFIX}agent-corrupt`]: "{not-valid-json",
      },
    });
    t.after(async () => {
      await harness.dispose();
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const config = agentType.defaults().config;

    const corruptAgent = createFakeAgent(config, { key: "agent-corrupt" });
    const corruptProps = renderActivityTranscriptProps(agentType, corruptAgent);
    const corruptTranscript = await corruptProps.read(new AbortController().signal);
    assert.deepEqual(corruptTranscript, { turns: [] });

    const ringHandle = createFakeAgentHandle({ key: "agent-ring" });
    const ringAgent = createFakeAgent(config, { key: "agent-ring" });
    for (let i = 1; i <= 55; i++) {
      const deliveryTracker = createFakeDelivery(config, {
        agent: ringHandle,
        eventId: `evt-ring-${i}`,
        content: `Turn number ${i}`,
      });
      await agentType.run!(deliveryTracker.delivery);
      await deliveryTracker.workingPromises[0];
    }

    const ringProps = renderActivityTranscriptProps(agentType, ringAgent);
    const ringTranscript = await ringProps.read(new AbortController().signal);
    assert.ok(ringTranscript);
    assert.equal(ringTranscript.turns.length, 50);

    const firstPrompt = ringTranscript.turns[0].items.find((i) => i.type === "prompt");
    const lastPrompt = ringTranscript.turns[49].items.find((i) => i.type === "prompt");
    assert.ok(firstPrompt && firstPrompt.type === "prompt");
    assert.ok(lastPrompt && lastPrompt.type === "prompt");
    assert.equal(firstPrompt.text, "Turn number 6");
    assert.equal(lastPrompt.text, "Turn number 55");

    const rawStored = harness.storageData.get(`${TRANSCRIPT_PREFIX}agent-ring`);
    assert.ok(rawStored);
    const parsedStored = JSON.parse(rawStored) as { turns: TranscriptTurn[] };
    assert.equal(parsedStored.turns.length, 50);

    const otherAgent = createFakeAgent(config, { key: "agent-other" });
    const otherProps = renderActivityTranscriptProps(agentType, otherAgent);
    const otherTranscript = await otherProps.read(new AbortController().signal);
    assert.deepEqual(otherTranscript, { turns: [] });

    await agentType.retire!("agent-ring");
    assert.equal(
      harness.storageData.has(`${TRANSCRIPT_PREFIX}agent-ring`),
      false,
    );
    const afterRetire = await ringProps.read(new AbortController().signal);
    assert.deepEqual(afterRetire, { turns: [] });
  });

  it("tracks concurrent Turns on the same agent without losing persisted records or dropping working early", async (t) => {
    const plugin = await loadPlugin();
    const pendingPrompts = new Map<string, () => void>();

    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params) => {
            const sessionId = String(params.sessionId);
            return new Promise((resolve) => {
              pendingPrompts.set(sessionId, () => resolve({ stopReason: "end_turn" }));
            });
          },
        },
      }),
    });
    t.after(async () => {
      await harness.dispose();
    });

    await plugin.apply(harness.ctx);
    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const config = agentType.defaults().config;
    const handle = createFakeAgentHandle({ key: "agent-concurrent" });
    const agent = createFakeAgent(config, { key: "agent-concurrent" });

    const d1 = createFakeDelivery(config, {
      agent: handle,
      channelId: "chan-a",
      rootId: "thread-1",
      content: "Concurrent task 1",
    });
    const d2 = createFakeDelivery(config, {
      agent: handle,
      channelId: "chan-b",
      rootId: "thread-2",
      content: "Concurrent task 2",
    });

    await agentType.run!(d1.delivery);
    await agentType.run!(d2.delivery);

    const peer = harness.spawns[0].peer;
    await peer.waitForRequest("session/prompt", () => pendingPrompts.size === 2);

    const liveProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(liveProps.working, true);
    const liveTranscript = await liveProps.read(new AbortController().signal);
    assert.ok(liveTranscript);
    assert.equal(liveTranscript.turns.length, 2);
    assert.equal(liveTranscript.turns.every((turn) => turn.partial), true);

    const [sid1, sid2] = Array.from(pendingPrompts.keys());
    pendingPrompts.get(sid1)!();
    await d1.workingPromises[0];

    const midProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(midProps.working, true);

    pendingPrompts.get(sid2)!();
    await d2.workingPromises[0];

    const finalProps = renderActivityTranscriptProps(agentType, agent);
    assert.equal(finalProps.working, false);
    const finalTranscript = await finalProps.read(new AbortController().signal);
    assert.ok(finalTranscript);
    assert.equal(finalTranscript.turns.length, 2);
    assert.equal(finalTranscript.turns.every((turn) => !turn.partial), true);
    const promptTexts = finalTranscript.turns
      .map((turn) => turn.items.find((i) => i.type === "prompt"))
      .map((item) => (item && item.type === "prompt" ? item.text : ""))
      .sort();
    assert.deepEqual(promptTexts, ["Concurrent task 1", "Concurrent task 2"]);
  });

  it("wires live Activity tab subscriptions, refresh requests, and initialTranscript.done(), and renders safe fallbacks when Transcript UI is absent or agent is protected", async (t) => {
    const plugin = await loadPlugin();

    let releasePrompt!: () => void;
    const harness = createFakeBuzzContext({
      onSpawn: () => ({
        handlers: {
          "session/prompt": () =>
            new Promise((resolve) => {
              releasePrompt = () => resolve({ stopReason: "end_turn" });
            }),
        },
      }),
    });
    t.after(async () => {
      await harness.dispose();
    });

    const stateSlots: unknown[] = [];
    const effectCleanups: Array<(() => void) | undefined> = [];
    const effectDeps: Array<readonly unknown[] | undefined> = [];
    let hookIndex = 0;
    let effectIndex = 0;
    let renderCount = 0;
    let latestVNode: FakeVNode | undefined;
    let currentRenderFn: (() => FakeVNode) | undefined;

    const hookReact = {
      ...harness.ctx.react,
      useState<T>(initial: T | (() => T)) {
        const idx = hookIndex++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          const prev = stateSlots[idx] as T;
          stateSlots[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
          if (currentRenderFn) {
            latestVNode = runRender(currentRenderFn);
          }
        };
        return [stateSlots[idx] as T, setState];
      },
      useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
        const idx = effectIndex++;
        const prevDeps = effectDeps[idx];
        const changed =
          !prevDeps ||
          !deps ||
          deps.length !== prevDeps.length ||
          deps.some((d, i) => !Object.is(d, prevDeps[i]));
        if (changed) {
          effectCleanups[idx]?.();
          effectDeps[idx] = deps;
          const cleanup = effect();
          effectCleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
        }
      },
    };
    const runRender = (fn: () => FakeVNode): FakeVNode => {
      hookIndex = 0;
      effectIndex = 0;
      renderCount += 1;
      return fn();
    };

    (harness.ctx as { react: unknown }).react = hookReact;
    await plugin.apply(harness.ctx);

    const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
    const tab = agentType.tabs?.find((item) => item.role === "activity");
    assert.ok(tab, "Harness must register an Activity tab");
    assert.equal(tab.id, "activity");
    assert.equal(tab.title, "Activity");

    const config = agentType.defaults().config;
    const agent = createFakeAgent(config);
    let initialDoneCalls = 0;
    const initialTranscript = {
      opening: 1,
      done: () => {
        initialDoneCalls += 1;
      },
    };

    const ActivityTab = tab.component as (
      props: AgentViewProps<AntigravityConfig>,
    ) => unknown;
    currentRenderFn = () =>
      ActivityTab({
        agent,
        initialTranscript,
        save: async () => {},
      }) as FakeVNode;
    latestVNode = runRender(currentRenderFn);

    assert.equal(initialDoneCalls, 1, "Activity tab must call initialTranscript.done()");
    const propsBefore = latestVNode.props as unknown as TranscriptProps<Transcript>;
    assert.equal(propsBefore.working, false);
    assert.equal(propsBefore.refreshWhileWorking, true);
    assert.equal(propsBefore.readKey, `antigravity:${agent.key}`);

    const readAgainBefore = propsBefore.readAgain;
    propsBefore.onRefreshRequested?.();
    const propsAfterRefresh = latestVNode.props as unknown as TranscriptProps<Transcript>;
    assert.notEqual(propsAfterRefresh.readAgain, readAgainBefore);

    const rendersBeforeTurn = renderCount;
    const delivery = createFakeDelivery(config, { content: "Live subscription check" });
    await agentType.run!(delivery.delivery);
    await harness.spawns[0].peer.waitForRequest("session/prompt");

    assert.ok(renderCount > rendersBeforeTurn, "Live turn start must trigger Activity tab re-render");
    assert.equal((latestVNode.props as unknown as TranscriptProps<Transcript>).working, true);

    releasePrompt();
    await delivery.workingPromises[0];
    assert.equal((latestVNode.props as unknown as TranscriptProps<Transcript>).working, false);

    for (const cleanup of effectCleanups) cleanup?.();

    const protectedAgent = createFakeAgent(config, { protection: { mode: "native" } });
    const protectedVNode = ActivityTab({
      agent: protectedAgent,
      save: async () => {},
    }) as FakeVNode;
    assert.equal(protectedVNode.type, "div");
    const protectedText = JSON.stringify(protectedVNode);
    assert.match(protectedText, /protected/i);

    const fallbackHarness = createFakeBuzzContext({
      capabilities: { transcriptUi: false },
      initialStorage: Object.fromEntries(harness.storageData.entries()),
    });
    t.after(async () => {
      await fallbackHarness.dispose();
    });
    await plugin.apply(fallbackHarness.ctx);
    const fallbackType = fallbackHarness.getRegisteredType<AntigravityConfig>("antigravity");
    const fallbackTab = fallbackType.tabs!.find((item) => item.role === "activity")!;
    const FallbackComponent = fallbackTab.component as (
      props: AgentViewProps<AntigravityConfig>,
    ) => unknown;
    const fallbackVNode = FallbackComponent({
      agent,
      save: async () => {},
    }) as FakeVNode;
    const fallbackText = JSON.stringify(fallbackVNode);
    assert.match(fallbackText, /unavailable/i);
    assert.match(fallbackText, /1 recent Antigravity turn is recorded/i);
  });
});
