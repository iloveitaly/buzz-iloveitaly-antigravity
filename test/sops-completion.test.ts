import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  Agent,
  CompletionResult,
  ComposerCompletionProps,
  ComposerSession,
  ComposerToolProps,
  HostProcess,
} from "@buzz/author";
import type { AntigravityConfig } from "../src/config.ts";
import {
  extractMarkdownSummary,
  parseSopFileList,
  sopsQuery,
} from "../src/sops-completion.ts";
import { createFakeAgent, createFakeBuzzContext } from "./helpers/fake-buzz-ctx.ts";
import { createStatefulFakeReact } from "./helpers/fake-react-renderer.ts";
import { loadPlugin } from "./helpers/load-plugin.ts";

function makeProcessOutput(stdout: string, exitCode = 0): (opts: {
  onStdout?: (data: string) => void;
}) => HostProcess {
  return (opts) => {
    const exited = new Promise<number | null>((resolve) => {
      queueMicrotask(() => {
        if (stdout) opts.onStdout?.(stdout);
        resolve(exitCode);
      });
    });
    return {
      write: async () => {},
      end: async () => {},
      kill: async () => {},
      exited,
    };
  };
}

describe("Agent-specific sops/ Markdown autocomplete", () => {
  it("matches sops/ queries cleanly and rejects URLs and mid-word matches", () => {
    assert.deepEqual(sopsQuery("sops/", 5), { start: 0, end: 5, query: "" });
    assert.deepEqual(sopsQuery("please follow sops/rev", 22), {
      start: 14,
      end: 22,
      query: "rev",
    });
    assert.deepEqual(sopsQuery("(sops/sub/doc", 13), {
      start: 1,
      end: 13,
      query: "sub/doc",
    });
    assert.equal(sopsQuery("https://example.com/sops/foo", 28), null);
    assert.equal(sopsQuery("foosops/bar", 11), null);
    assert.equal(sopsQuery("sops/done next", 14), null);
  });

  it("normalizes find output to unique sorted .md relative paths and extracts Markdown summaries", () => {
    assert.deepEqual(
      parseSopFileList(
        "./deploy.md\n./notes.txt\n./sub/checklist.MD\n../escape.md\n/abs.md\ndeploy.md\n\n./alpha.md\n",
      ),
      ["alpha.md", "deploy.md", "sub/checklist.MD"],
    );

    assert.equal(
      extractMarkdownSummary(
        "---\ntitle: Texts\ndescription: \"How to review incoming texts\"\n---\n# Ignored Heading\n",
      ),
      "How to review incoming texts",
    );
    assert.equal(
      extractMarkdownSummary("\n## Deploy Runbook ##\nDetails here.\n"),
      "Deploy Runbook",
    );
  });

  it("lists .md SOPs for a single addressed Antigravity agent, extracts summaries, caches per workspace, and filters by query", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const agentA = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/alpha",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      {
        key: "agent-alpha",
        pubkey: "a".repeat(64),
        name: "Alpha",
      },
    ) as Agent;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      agents: [agentA],
      existingDirs: ["/work/alpha", "/work/alpha/sops"],
      files: {
        "/work/alpha/sops/review-texts.md":
          "---\ndescription: Steps for reviewing customer texts\n---\n# Review Texts\n",
        "/work/alpha/sops/ops/deploy.md": "# Production Deploy Checklist\nRun tests first.\n",
      },
      onSpawn: (id, options) => {
        assert.equal(id, "list-sops");
        assert.equal(options.cwd, "/work/alpha/sops");
        return makeProcessOutput(
          "./review-texts.md\n./ops/deploy.md\n./ignored.txt\n",
        )(options);
      },
    });

    try {
      await plugin.apply(harness.ctx);
      assert.equal(harness.registeredCompletions.length, 1);

      const completion = harness.registeredCompletions[0];
      const CompletionComp = completion.component as (
        props: ComposerCompletionProps,
      ) => unknown;
      const contextTool = harness.registeredTools.find(
        (t) => t.id === "antigravity-sops-context",
      )!;
      assert.ok(contextTool, "must register antigravity-sops-context tool");
      const ToolComp = contextTool.component as (
        props: ComposerToolProps,
      ) => unknown;
      const session: ComposerSession = { scope: "wss://relay.example.test" };

      const toolMount = fakeReact.mount(ToolComp, {
        scope: "wss://relay.example.test",
        channelId: "chan-1",
        recipients: [{ pubkey: agentA.pubkey, name: agentA.name }],
      });

      let published: CompletionResult | undefined;
      const getPublished = (): CompletionResult | undefined => published;
      const publish = (result: CompletionResult) => {
        published = result;
        return () => {
          if (published === result) published = undefined;
        };
      };

      const renderQuery = (text: string) => {
        const q = completion.match(
          { revision: 1, text, start: text.length, end: text.length },
          { session, scope: "wss://relay.example.test", channelId: "chan-1" },
        );
        assert.ok(q, `expected completion match for ${text}`);
        return fakeReact.mount(CompletionComp, {
          session,
          scope: "wss://relay.example.test",
          channelId: "chan-1",
          observation: {
            revision: 1,
            text,
            start: text.length,
            end: text.length,
          },
          query: q,
          publish,
        });
      };

      const m1 = renderQuery("run sops/");
      await new Promise((r) => setTimeout(r, 20));

      const res1 = getPublished();
      assert.ok(res1);
      assert.deepEqual(
        res1.items.map((item) => ({
          label: item.label,
          detail: item.detail,
          edit: item.edit,
        })),
        [
          {
            label: "sops/ops/deploy.md",
            detail: "Production Deploy Checklist",
            edit: { text: "sops/ops/deploy.md" },
          },
          {
            label: "sops/review-texts.md",
            detail: "Steps for reviewing customer texts",
            edit: { text: "sops/review-texts.md" },
          },
        ],
      );
      m1.unmount();
      assert.equal(getPublished(), undefined);

      // Typing further filters cached results without re-spawning find.
      const m2 = renderQuery("run sops/rev");
      const res2 = getPublished();
      assert.ok(res2);
      assert.deepEqual(
        res2.items.map((item) => item.label),
        ["sops/review-texts.md"],
      );
      assert.equal(harness.spawns.length, 1);

      m2.unmount();
      toolMount.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("stays strictly agent-specific across multiple agents and Solo/DM channels without ever merging", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const agentA = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/alpha",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      { key: "agent-a", pubkey: "a".repeat(64), name: "Alpha" },
    ) as Agent;
    const agentB = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/beta",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      { key: "agent-b", pubkey: "b".repeat(64), name: "Beta" },
    ) as Agent;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      agents: [agentA, agentB],
      existingDirs: ["/work/alpha", "/work/alpha/sops", "/work/beta", "/work/beta/sops"],
      onSpawn: (_id, options) => {
        if (options.cwd === "/work/alpha/sops") {
          return makeProcessOutput("./alpha-only.md\n")(options);
        }
        if (options.cwd === "/work/beta/sops") {
          return makeProcessOutput("./beta-only.md\n")(options);
        }
        return makeProcessOutput("")(options);
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const completion = harness.registeredCompletions[0];
      const CompletionComp = completion.component as (
        props: ComposerCompletionProps,
      ) => unknown;
      const contextTool = harness.registeredTools.find(
        (t) => t.id === "antigravity-sops-context",
      )!;
      assert.ok(contextTool, "must register antigravity-sops-context tool");
      const ToolComp = contextTool.component as (
        props: ComposerToolProps,
      ) => unknown;
      const session: ComposerSession = {
        scope: "wss://relay.example.test",
        channels: {
          get: (id) =>
            id === "dm-beta"
              ? { id, channelType: "dm", participants: [agentB.pubkey] }
              : undefined,
        },
      };

      let published: CompletionResult | undefined;
      const getPublished = (): CompletionResult | undefined => published;
      const publish = (result: CompletionResult) => {
        published = result;
        return () => {
          if (published === result) published = undefined;
        };
      };

      const runCompletion = async (channelId: string, text: string) => {
        const q = completion.match(
          { revision: 1, text, start: text.length, end: text.length },
          { session, scope: "wss://relay.example.test", channelId },
        )!;
        const mounted = fakeReact.mount(CompletionComp, {
          session,
          scope: "wss://relay.example.test",
          channelId,
          observation: { revision: 1, text, start: text.length, end: text.length },
          query: q,
          publish,
        });
        await new Promise((r) => setTimeout(r, 20));
        return mounted;
      };

      // Neither addressed in group channel -> nothing published
      const mNone = await runCompletion("chan-group", "sops/");
      assert.equal(getPublished(), undefined);
      mNone.unmount();

      // Solo chat audience selects Agent A -> only Alpha SOPs
      const toolAlpha = fakeReact.mount(ToolComp, {
        scope: "wss://relay.example.test",
        channelId: "chan-solo",
        audience: { recipients: [{ pubkey: agentA.pubkey, name: agentA.name }] },
      });
      const mAlpha = await runCompletion("chan-solo", "sops/");
      assert.deepEqual(
        getPublished()?.items.map((i) => i.label),
        ["sops/alpha-only.md"],
      );
      mAlpha.unmount();
      toolAlpha.unmount();

      // Both agents addressed -> status hint, never merged
      const toolBoth = fakeReact.mount(ToolComp, {
        scope: "wss://relay.example.test",
        channelId: "chan-group",
        recipients: [
          { pubkey: agentA.pubkey, name: agentA.name },
          { pubkey: agentB.pubkey, name: agentB.name },
        ],
      });
      const mBoth = await runCompletion("chan-group", "sops/");
      assert.deepEqual(getPublished(), {
        items: [],
        status: "Mention one Antigravity agent to browse SOPs.",
      });
      mBoth.unmount();
      toolBoth.unmount();

      // DM with Agent B (no inline @mention) -> only Beta SOPs
      const mDmBeta = await runCompletion("dm-beta", "sops/");
      assert.deepEqual(
        getPublished()?.items.map((i) => i.label),
        ["sops/beta-only.md"],
      );
      mDmBeta.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("does not spawn list-sops or publish anything when workspace lacks a sops/ folder", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const agent = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/no-sops",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      { key: "agent-nosops", pubkey: "c".repeat(64), name: "Gamma" },
    ) as Agent;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      agents: [agent],
      existingDirs: ["/work/no-sops"],
    });

    try {
      await plugin.apply(harness.ctx);
      const completion = harness.registeredCompletions[0];
      const CompletionComp = completion.component as (
        props: ComposerCompletionProps,
      ) => unknown;
      const session: ComposerSession = { scope: "wss://relay.example.test" };
      let published: CompletionResult | undefined;
      const text = "@Gamma sops/";
      const q = completion.match(
        { revision: 1, text, start: text.length, end: text.length },
        { session, scope: "wss://relay.example.test", channelId: "chan-1" },
      )!;
      const mounted = fakeReact.mount(CompletionComp, {
        session,
        scope: "wss://relay.example.test",
        channelId: "chan-1",
        observation: { revision: 1, text, start: text.length, end: text.length },
        query: q,
        publish: (res: CompletionResult) => {
          published = res;
          return () => {};
        },
      });
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(harness.spawns.length, 0);
      assert.equal(published, undefined);
      mounted.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("ignores non-collapsed selections, skips listing protected agents, and skips host.readFile summaries for sandboxed agents", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const protectedAgent = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/prot",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      { key: "agent-prot", pubkey: "d".repeat(64), name: "Prot", protection: { mode: "native" } },
    ) as Agent;

    const sandboxedAgent = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/sbx",
        scope: "thread",
        sandbox: true,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      { key: "agent-sbx", pubkey: "e".repeat(64), name: "Sbx" },
    ) as Agent;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      agents: [protectedAgent, sandboxedAgent],
      existingDirs: ["/work/prot/sops", "/work/sbx/sops"],
      files: {
        "/work/sbx/sops/deploy.md": "# Secret Deploy SOP\n",
      },
      onSpawn: (id, opts) => {
        if (id === "list-sops") {
          return makeProcessOutput("./deploy.md\n")(opts);
        }
        return {};
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const completion = harness.registeredCompletions[0];
      const CompletionComp = completion.component as (
        props: ComposerCompletionProps,
      ) => unknown;
      const session: ComposerSession = { scope: "wss://relay.example.test" };

      // 1. Non-collapsed selection (start !== end) must return null
      const selText = "@Sbx sops/dep";
      assert.equal(
        completion.match(
          { revision: 1, text: selText, start: 5, end: selText.length },
          { session, scope: "wss://relay.example.test", channelId: "chan-1" },
        ),
        null,
      );

      // 2. Protected agent skips spawning list-sops completely
      const protText = "@Prot sops/";
      const protQuery = completion.match(
        { revision: 1, text: protText, start: protText.length, end: protText.length },
        { session, scope: "wss://relay.example.test", channelId: "chan-1" },
      )!;
      let protPublished: CompletionResult | undefined;
      const protMount = fakeReact.mount(CompletionComp, {
        session,
        scope: "wss://relay.example.test",
        channelId: "chan-1",
        observation: { revision: 1, text: protText, start: protText.length, end: protText.length },
        query: protQuery,
        publish: (res: CompletionResult) => {
          protPublished = res;
          return () => {};
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(harness.spawns.length, 0);
      assert.equal(protPublished, undefined);
      protMount.unmount();

      // 3. Sandboxed agent lists SOP paths without calling host.readFile
      const sbxText = "@Sbx sops/";
      const sbxQuery = completion.match(
        { revision: 1, text: sbxText, start: sbxText.length, end: sbxText.length },
        { session, scope: "wss://relay.example.test", channelId: "chan-1" },
      )!;
      let sbxPublished: CompletionResult | undefined;
      const sbxMount = fakeReact.mount(CompletionComp, {
        session,
        scope: "wss://relay.example.test",
        channelId: "chan-1",
        observation: { revision: 1, text: sbxText, start: sbxText.length, end: sbxText.length },
        query: sbxQuery,
        publish: (res: CompletionResult) => {
          sbxPublished = res;
          return () => {};
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await sbxMount.flush();
      assert.equal(harness.spawns.length, 1);
      assert.equal(harness.readFileCalls.length, 0);
      assert.equal(sbxPublished?.items[0]?.label, "sops/deploy.md");
      assert.equal(sbxPublished?.items[0]?.detail, undefined);
      sbxMount.unmount();
    } finally {
      await harness.dispose();
    }
  });

  it("prefers native host.listFiles (depth <= 4, no subprocess) with list-sops fallback and declares endKeys: []", async () => {
    const plugin = await loadPlugin();
    const fakeReact = createStatefulFakeReact();

    const agentA = createFakeAgent<AntigravityConfig>(
      {
        model: "",
        effort: "",
        instructions: "",
        workspace: "/work/native-list",
        scope: "thread",
        sandbox: false,
        minimalPrompt: false,
        includeDefaultCustomizations: true,
      },
      {
        key: "agent-native-list",
        pubkey: "c".repeat(64),
        name: "Native",
      },
    ) as Agent;

    const harness = createFakeBuzzContext({
      react: fakeReact.react,
      agents: [agentA],
      capabilities: { listFiles: true },
      existingDirs: ["/work/native-list", "/work/native-list/sops"],
      files: {
        "/work/native-list/sops/release.md": "# Release Runbook\n",
        "/work/native-list/sops/a/b/c/d/too-deep.md": "# Ignored Deep File\n",
      },
    });

    try {
      await plugin.apply(harness.ctx);
      const completion = harness.registeredCompletions[0];
      assert.deepEqual(completion.endKeys, []);
      assert.equal(completion.style, "mention");

      const CompletionComp = completion.component as (
        props: ComposerCompletionProps,
      ) => unknown;
      const session: ComposerSession = { scope: "wss://relay.example.test" };
      const text = "@Native sops/";
      const query = completion.match(
        { revision: 1, text, start: text.length, end: text.length },
        { session, scope: "wss://relay.example.test", channelId: "chan-1" },
      )!;

      let published: CompletionResult | undefined;
      const mounted = fakeReact.mount(CompletionComp, {
        session,
        scope: "wss://relay.example.test",
        channelId: "chan-1",
        observation: { revision: 1, text, start: text.length, end: text.length },
        query,
        publish: (res: CompletionResult) => {
          published = res;
          return () => {};
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await mounted.flush();

      assert.equal(harness.spawns.length, 0, "must not spawn list-sops when host.listFiles succeeds");
      assert.deepEqual(
        published?.items.map((item) => item.label),
        ["sops/release.md"],
        "must include shallow .md files and enforce depth <= 4",
      );
      mounted.unmount();
    } finally {
      await harness.dispose();
    }
  });
});
