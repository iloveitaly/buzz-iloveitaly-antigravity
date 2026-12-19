import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ComposerToolProps, KeyBinding } from "@buzz/author";
import type { AntigravityConfig } from "../src/config.ts";
import {
  createFakeAgentHandle,
  createFakeBuzzContext,
  createFakeDelivery,
} from "./helpers/fake-buzz-ctx.ts";
import { createStatefulFakeReact, type RenderedNode } from "./helpers/fake-react-renderer.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

const QUEUE_TOGGLE_SHORTCUT_ID = "toggle-queue-next";
const QUEUE_TOGGLE_TOOL_ID = "antigravity-queue-next";

type FakeElement = {
  form?: object;
  thread?: boolean;
  closest(selector: string): unknown;
};

function makeFakeComposerElement(form: object, thread = true): FakeElement {
  return {
    form,
    thread,
    closest(selector: string): unknown {
      if (selector.includes("form")) return form;
      if (thread && selector.includes("data-thread")) return form;
      return null;
    },
  };
}

function attachRefFromTree(node: RenderedNode | undefined, el: FakeElement): void {
  const ref = node?.props.ref;
  if (typeof ref === "function") {
    (ref as (v: unknown) => void)(el);
  }
}

describe("Ctrl+Q thread queue toggle & armed-only Queue pill", () => {
  it("registers Ctrl+Q shortcut (allowInEditable) and send-placed Queue tool with older-host fallback", async () => {
    const plugin = await loadPlugin();
    const modernHarness = createFakeBuzzContext({
      capabilities: { sendTools: true, shortcuts: true },
    });
    const olderHarness = createFakeBuzzContext({
      capabilities: { sendTools: false, shortcuts: false },
    });

    try {
      await plugin.apply(modernHarness.ctx);
      const shortcut = modernHarness.registeredShortcuts.find(
        (s) => s.id === QUEUE_TOGGLE_SHORTCUT_ID,
      );
      assert.ok(shortcut, "must register toggle-queue-next shortcut");
      assert.equal(shortcut.allowInEditable, true);
      const bindings = (
        Array.isArray(shortcut.binding) ? shortcut.binding : [shortcut.binding]
      ) as readonly KeyBinding[];
      assert.deepEqual(bindings[0], { key: "q", ctrl: true });

      const tool = modernHarness.registeredTools.find((t) => t.id === QUEUE_TOGGLE_TOOL_ID);
      assert.ok(tool, "must register antigravity-queue-next composer tool");
      assert.equal(tool.placement, "send");

      await plugin.apply(olderHarness.ctx);
      assert.equal(olderHarness.registeredShortcuts.length, 0);
      const olderTool = olderHarness.registeredTools.find((t) => t.id === QUEUE_TOGGLE_TOOL_ID);
      assert.ok(olderTool);
      assert.equal(olderTool.placement, undefined, "must omit placement when sendTools is absent");
    } finally {
      await modernHarness.dispose();
      await olderHarness.dispose();
    }
  });

  it("activates only inside a focused working thread, disambiguates multiple composers, shows armed-only Queue pill, queues next owner message without prefix, and auto-clears", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();
    const promptResolvers: Array<(val: unknown) => void> = [];
    const receivedPrompts: string[] = [];

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      capabilities: { ui14: true, sendTools: true, shortcuts: true },
      harnessOverrides: {
        // Allow teammate mentions in shared threads to be admitted so we verify
        // they cannot steal the owner's local Queue toggle.
        conversation: async (delivery, scope) => {
          if (delivery.trigger.type !== "mention") return undefined;
          const channel = delivery.channelId ?? "chan-1";
          const rootTag = delivery.trigger.event.tags.find(
            (t) => t[0] === "e" && t[3] === "root",
          )?.[1];
          const root = scope === "thread" ? rootTag ?? delivery.trigger.event.id : undefined;
          return Object.freeze({
            key: root ? `${channel}/${root}` : channel,
            channel,
            ...(root ? { root } : {}),
            topLevel: !rootTag,
            where: root ? `thread ${root} in ${channel}` : `channel ${channel}`,
          });
        },
      },
      onSpawn: () => ({
        handlers: {
          "session/prompt": (params) => {
            const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
            receivedPrompts.push(blocks.map((b) => b.text ?? "").join(""));
            return new Promise((resolve) => {
              promptResolvers.push(resolve);
            });
          },
        },
      }),
    });

    const prevDocument = (globalThis as Record<string, unknown>).document;
    const formThreadA = { id: "form-thread-a" };
    const formThreadB = { id: "form-thread-b" };
    const formChannel = { id: "form-channel" };
    const inputThreadA = makeFakeComposerElement(formThreadA, true);
    const inputThreadB = makeFakeComposerElement(formThreadB, true);
    const inputChannel = makeFakeComposerElement(formChannel, false);
    const fakeDoc: { activeElement: FakeElement | null } = { activeElement: inputThreadA };
    (globalThis as Record<string, unknown>).document = fakeDoc;

    try {
      await plugin.apply(harness.ctx);
      const agentType = harness.getRegisteredType<AntigravityConfig>("antigravity");
      const shortcut = harness.registeredShortcuts.find(
        (s) => s.id === QUEUE_TOGGLE_SHORTCUT_ID,
      )!;
      const tool = harness.registeredTools.find((t) => t.id === QUEUE_TOGGLE_TOOL_ID)!;
      const ToolComp = tool.component as (props: ComposerToolProps) => unknown;

      let focusCalls = 0;
      const threadAProps: ComposerToolProps = {
        scope: "scope-1",
        channelId: "chan-q",
        threadRootId: "root-a",
        recipients: [{ pubkey: "agent-pubkey-1", name: "Antigravity" }],
        focus: () => {
          focusCalls += 1;
        },
      };
      const threadBProps: ComposerToolProps = {
        scope: "scope-1",
        channelId: "chan-q",
        threadRootId: "root-b",
        recipients: [{ pubkey: "agent-pubkey-1", name: "Antigravity" }],
      };
      const channelProps: ComposerToolProps = {
        scope: "scope-1",
        channelId: "chan-q",
        recipients: [{ pubkey: "agent-pubkey-1", name: "Antigravity" }],
      };

      const mountA = fakeReact.mount(ToolComp, threadAProps);
      const mountB = fakeReact.mount(ToolComp, threadBProps);
      const mountChannel = fakeReact.mount(ToolComp, channelProps);
      await mountA.flush();
      await mountB.flush();
      await mountChannel.flush();

      // While idle: nothing renders and Ctrl+Q is ineligible
      assert.equal(mountA.tree, null);
      assert.equal(mountChannel.tree, null);
      assert.equal(shortcut.when?.(), false);

      // Start active turns in both Thread A and Thread B
      const cfg: AntigravityConfig = {
        ...agentType.defaults().config,
        workspace: "~/work",
        scope: "thread",
      };
      const turnA1 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-q",
        rootId: "root-a",
        eventId: "evt-a1",
        content: "Work on task A",
      });
      await agentType.run!(turnA1.delivery);
      await mountA.flush();

      // Working in Thread A, not armed -> hidden zero-footprint anchor only (no visible Queue pill)
      const anchorA = mountA.find((n) => n.props["data-antigravity-queue-anchor"] === "");
      assert.ok(anchorA, "must mount hidden anchor inside working thread composer");
      assert.equal(
        mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"),
        undefined,
        "must stay armed-only (hidden while steering)",
      );
      attachRefFromTree(anchorA, makeFakeComposerElement(formThreadA, true));

      // Top-level channel composer stays null even while thread is working
      await mountChannel.flush();
      assert.equal(mountChannel.tree, null);

      // Focus inside top-level channel composer -> Ctrl+Q must NOT activate
      fakeDoc.activeElement = inputChannel;
      assert.equal(shortcut.when?.(), false);

      // Focus inside Thread B (not working yet) -> Ctrl+Q must NOT activate
      fakeDoc.activeElement = inputThreadB;
      assert.equal(shortcut.when?.(), false);

      // Focus inside Thread A (working) -> Ctrl+Q arms Thread A only and shows Queue pill
      fakeDoc.activeElement = inputThreadA;
      assert.equal(shortcut.when?.(), true);
      await shortcut.run();
      await mountA.flush();

      const pillA = mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed");
      assert.ok(pillA, "Ctrl+Q must reveal armed Queue pill beside Send");
      assert.ok(
        mountA.find((n) => n.type === "PluginUi.Badge" && n.props.tone === "warning"),
        "Queue pill must use warning PluginUi.Badge when available",
      );
      attachRefFromTree(pillA, makeFakeComposerElement(formThreadA, true));

      // Clicking the Queue pill disarms it and refocuses the composer
      (pillA.props.onClick as () => void)();
      await mountA.flush();
      assert.equal(focusCalls, 1);
      assert.equal(
        mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"),
        undefined,
      );
      attachRefFromTree(
        mountA.find((n) => n.props["data-antigravity-queue-anchor"] === ""),
        makeFakeComposerElement(formThreadA, true),
      );

      // When explicitly addressing only another non-Antigravity agent, shortcut & pill disable
      mountA.rerender({
        ...threadAProps,
        recipients: [{ pubkey: "other-agent-pubkey", name: "Claude" }],
      });
      await mountA.flush();
      assert.equal(mountA.tree, null);
      assert.equal(shortcut.when?.(), false);

      // Restore Antigravity recipient, re-attach anchor, and arm with Ctrl+Q
      mountA.rerender(threadAProps);
      await mountA.flush();
      attachRefFromTree(
        mountA.find((n) => n.props["data-antigravity-queue-anchor"] === ""),
        makeFakeComposerElement(formThreadA, true),
      );
      await shortcut.run();
      await mountA.flush();
      assert.ok(mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"));

      // Another person's message in the same thread must NOT steal the owner's armed toggle
      const otherPersonMsg = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-q",
        rootId: "root-a",
        eventId: "evt-other",
        authorPubkey: "teammate-pubkey-99",
        content: "Teammate steer",
      });
      await agentType.run!(otherPersonMsg.delivery);
      assert.deepEqual(otherPersonMsg.acknowledgedCalls, [{ steering: true }]);
      await mountA.flush();
      assert.ok(
        mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"),
        "teammate message must not disarm owner's Queue pill",
      );

      // Owner sends plain follow-up (no /queue prefix) -> queues behind active turn and disarms pill
      const ownerQueuedMsg = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-q",
        rootId: "root-a",
        eventId: "evt-owner-q",
        content: "Run tests next",
      });
      await agentType.run!(ownerQueuedMsg.delivery);
      await mountA.flush();

      assert.equal(
        mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"),
        undefined,
        "sending owner message must consume and disarm the Queue pill",
      );
      assert.deepEqual(ownerQueuedMsg.acknowledgedCalls, [undefined]);
      assert.equal(ownerQueuedMsg.acceptedCount, 0, "queued message must wait for active turn");
      assert.deepEqual(ownerQueuedMsg.steps, [
        { tool: "Queued", target: "waiting for current turn" },
      ]);

      // Finish active turn (initial + teammate steer) -> queued message runs cleanly with untouched text
      promptResolvers[0]({ stopReason: "end_turn" });
      promptResolvers[1]({ stopReason: "end_turn" });
      assert.deepEqual(await turnA1.workingPromises[0], { ok: true });
      assert.deepEqual(await otherPersonMsg.workingPromises[0], { ok: true });

      // Wait briefly for drainQueue to start the queued turn
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(ownerQueuedMsg.acceptedCount, 1);
      assert.match(receivedPrompts[2], /Run tests next$/);

      // Arm Queue again while queued turn is active, then finish turn without sending -> must auto-clear
      await mountA.flush();
      attachRefFromTree(
        mountA.find((n) => n.props["data-antigravity-queue-anchor"] === ""),
        makeFakeComposerElement(formThreadA, true),
      );
      await shortcut.run();
      await mountA.flush();
      assert.ok(mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"));

      promptResolvers[2]({ stopReason: "end_turn" });
      assert.deepEqual(await ownerQueuedMsg.workingPromises[0], { ok: true });
      await mountA.flush();
      assert.equal(
        mountA.tree,
        null,
        "pill must disappear and auto-disarm once active turn finishes",
      );

      // Next turn after idle must NOT be pre-armed
      const turnA3 = createFakeDelivery<AntigravityConfig>(cfg, {
        channelId: "chan-q",
        rootId: "root-a",
        eventId: "evt-a3",
        content: "Fresh turn after idle",
      });
      await agentType.run!(turnA3.delivery);
      await mountA.flush();
      assert.equal(
        mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"),
        undefined,
        "previously auto-cleared toggle must not stay armed on a subsequent turn",
      );
      promptResolvers[3]({ stopReason: "end_turn" });
      assert.deepEqual(await turnA3.workingPromises[0], { ok: true });

      // Start turn in Thread B (with second agent) to verify independent composer disambiguation
      const turnB1 = createFakeDelivery<AntigravityConfig>(cfg, {
        agent: createFakeAgentHandle({ key: "agent-1", pubkey: "agent-pubkey-1" }),
        channelId: "chan-q",
        rootId: "root-b",
        eventId: "evt-b1",
        content: "Work on B",
      });
      await agentType.run!(turnB1.delivery);
      await mountB.flush();
      attachRefFromTree(
        mountB.find((n) => n.props["data-antigravity-queue-anchor"] === ""),
        makeFakeComposerElement(formThreadB, true),
      );
      fakeDoc.activeElement = inputThreadB;
      assert.equal(shortcut.when?.(), true);
      await shortcut.run();
      await mountB.flush();
      assert.ok(mountB.find((n) => n.props["data-antigravity-queue-pill"] === "armed"));
      assert.equal(mountA.find((n) => n.props["data-antigravity-queue-pill"] === "armed"), undefined);
      promptResolvers[4]({ stopReason: "end_turn" });
      assert.deepEqual(await turnB1.workingPromises[0], { ok: true });

      mountA.unmount();
      mountB.unmount();
      mountChannel.unmount();
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
      await harness.dispose();
    }
  });
});
