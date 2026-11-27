import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspectWorkspaceAgentsMd } from "../src/workspace-inspect.ts";
import { createFakeBuzzContext } from "./helpers/fake-buzz-ctx.ts";

describe("Workspace AGENTS.md inspection (non-creating)", () => {
  it("detects AGENTS.md without creating directories and returns byte count, firstLine, and preview", async () => {
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/agents/reviewer"],
      files: {
        "/Users/alice/agents/reviewer/AGENTS.md":
          "# Code Reviewer\nAlways audit security boundaries.\nCheck tests carefully.\n",
      },
    });

    const result = await inspectWorkspaceAgentsMd(
      harness.ctx.host,
      "~/agents/reviewer",
    );

    assert.equal(result.status, "found");
    if (result.status === "found") {
      assert.equal(result.resolvedDir, "/Users/alice/agents/reviewer");
      assert.equal(
        result.bytes,
        Buffer.byteLength(
          "# Code Reviewer\nAlways audit security boundaries.\nCheck tests carefully.\n",
          "utf8",
        ),
      );
      assert.equal(result.firstLine, "Code Reviewer");
      assert.match(result.preview, /Always audit security boundaries\./);
    }

    assert.deepEqual(harness.resolveDirectoryCalls, [
      { path: "~/agents/reviewer", options: { create: false } },
    ]);
    assert.deepEqual(harness.readFileCalls, [
      { path: "AGENTS.md", options: { cwd: "/Users/alice/agents/reviewer" } },
    ]);

    await harness.dispose();
  });

  it("reports missing AGENTS.md when directory exists without AGENTS.md", async () => {
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/agents/empty"],
    });

    const result = await inspectWorkspaceAgentsMd(
      harness.ctx.host,
      "~/agents/empty",
    );

    assert.deepEqual(result, {
      status: "missing",
      resolvedDir: "/Users/alice/agents/empty",
    });
    assert.deepEqual(harness.resolveDirectoryCalls, [
      { path: "~/agents/empty", options: { create: false } },
    ]);

    await harness.dispose();
  });

  it("reports directory-missing when resolveDirectory({ create: false }) throws without creating the folder", async () => {
    const harness = createFakeBuzzContext({
      homeDir: "/Users/alice",
      existingDirs: ["/Users/alice/agents/existing"],
    });

    const result = await inspectWorkspaceAgentsMd(
      harness.ctx.host,
      "~/agents/not-created-yet",
    );

    assert.deepEqual(result, { status: "directory-missing" });
    assert.deepEqual(harness.resolveDirectoryCalls, [
      { path: "~/agents/not-created-yet", options: { create: false } },
    ]);
    assert.equal(harness.readFileCalls.length, 0);

    await harness.dispose();
  });

  it("returns invalid for relative/malformed paths and unavailable when host lacks file APIs", async () => {
    const harness = createFakeBuzzContext();

    assert.deepEqual(
      await inspectWorkspaceAgentsMd(harness.ctx.host, "relative/path"),
      { status: "invalid" },
    );
    assert.deepEqual(
      await inspectWorkspaceAgentsMd(harness.ctx.host, "  "),
      { status: "invalid" },
    );
    assert.equal(harness.resolveDirectoryCalls.length, 0);

    const webHarness = createFakeBuzzContext({ desktop: false });
    assert.deepEqual(
      await inspectWorkspaceAgentsMd(webHarness.ctx.host, "~/agents/reviewer"),
      { status: "unavailable" },
    );

    await webHarness.dispose();
    await harness.dispose();
  });
});
