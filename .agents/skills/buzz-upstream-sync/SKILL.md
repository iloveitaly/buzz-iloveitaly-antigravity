---
name: buzz-upstream-sync
description: >-
  Audit upstream Block Buzz Desktop releases (block/buzz-app) against this Buzz
  plugin and implement relevant API upgrades, bug fixes, and UI alignments. Use
  whenever the user says Buzz was updated to a new version, asks "anything
  between 1.0.X-1.0.Y?", asks to check the Buzz changelog or release notes for
  new plugin features, or wants to sync vendored @buzz/author types, PluginUi
  controls, AgentType/HarnessKit/Conversation hooks, or manifest capabilities
  with a newer Buzz Desktop release.
---

# Buzz Upstream Sync

Systematically inspect upstream `block/buzz-app` changes between this plugin's
current target Buzz version and a newer Buzz Desktop release, filter for
capabilities external plugins can actually use, report findings clearly, and
implement approved updates safely.

For the exact upstream contract file map, `gh api` commands, and known
bundled-only traps, read
[references/buzz-contract-surfaces.md](./references/buzz-contract-surfaces.md).

---

## Workflow

### 1. Establish the True Baseline and Target Version

Never rely on memory or stale notes for what the plugin already supports.

1. Read the current target version from the header of `types/buzz-author.d.ts`
   and inspect recent history (`git log -n 5 --oneline`) plus `PRODUCT.md` and
   `manifest.json`.
2. Resolve the target stable tag on `block/buzz-app`:
   ```sh
   gh release list --repo block/buzz-app --limit 30 | grep -v "Pre-release" | head -n 10
   ```
   Buzz's GitHub release bodies contain build metadata rather than curated
   changelogs; treat the git commit log and file diffs between `<from-tag>` and
   `<to-tag>` as the authoritative changelog.

### 2. Inspect Upstream Changes Across Both Commits and Contract Files

1. Fetch the commit list between `<from-tag>...<to-tag>` using GitHub's compare
   API to spot feature additions, bug fixes, and deprecations.
2. **Do not rely solely on compare's `files` array for large jumps** — GitHub
   caps it at 300 files. Always inspect the diff of `docs/plugin-authoring-guide.md`
   and check the canonical contract files directly at `?ref=<to-tag>` (see
   [references/buzz-contract-surfaces.md](./references/buzz-contract-surfaces.md)):
   - `src/plugins/api.ts` and `src/plugins/author.ts`
   - `src/features/agents/types.ts` (and `service.ts`)
   - `src/features/agent-harness/kit.ts`
   - `src/features/host/service.ts`
   - `src/features/plugin-ui/contract.ts`
   - `src/features/conversation/contracts.ts`
   - Reference bundled harnesses (`src/bundled/acp/`, `src/bundled/claude-code/`)
     to verify real-world usage patterns and wiring conventions.

### 3. Filter External-Safe APIs from Bundled-Only and CLI Traps

Before recommending any new capability, verify two boundaries:

1. **External vs. bundled plugin access:** Many fields on `AgentType`, `Host`,
   and `PluginManifest` are restricted to bundled plugins at runtime. Always
   verify in Buzz's TypeScript host (`this.bundled(...)`) and Rust backend
   (`src-tauri/src/` checks like `revision != "bundled"` or private Tauri
   `invoke(...)` commands) that an external plugin can actually call the full
   end-to-end flow (not just render settings UI for secrets it cannot read).
2. **Local `buzzodz` manifest compatibility:** Before recommending a new key in
   `manifest.json` (such as `minBuzzVersion` or a newly added `host` grant),
   verify that the user's installed `buzzodz` binary recognizes it:
   ```sh
   strings "$(command -v buzzodz)" | grep -i "<fieldName>"
   ```
   If the local `buzzodz` CLI predates the field, adding it to `manifest.json`
   will break `buzzodz plugin reload`. Prefer runtime feature-detection in code
   (`typeof ctx.ui?.Accordion === "function"`, `ctx.conversation?.registerDetailsPolicy?.(...)`,
   `typeof ctx.host?.listFiles === "function"`) so the plugin upgrades gracefully
   on newer Buzz builds without breaking older hosts or `buzzodz`.

### 4. Present a Structured Triage Report (Before Editing)

Unless the user explicitly instructed to implement everything immediately,
report findings first in three clear buckets:

1. **Worth Adopting in This Plugin** — Concrete API upgrades, UI alignments, or
   bug fixes with exact local file references, expected UX impact, and any
   compatibility caveats.
2. **Free Improvements Inherited Automatically** — Host, runner, activity-bubble,
   or MCP fixes that improve this plugin with zero code changes.
3. **Not Applicable or Bundled-Only** — Explicitly list tempting upstream
   features that are bundled-only (with the exact reason) or unrelated to an
   agent harness, so the user knows they were evaluated and intentionally skipped.

Wait for the user to confirm which items to implement.

### 5. Implement Approved Changes

When implementing:

1. **Sync vendored types first:** Update `types/buzz-author.d.ts` (including its
   top Buzz Desktop version comment) to match the exact upstream types at
   `<to-tag>`. Never introduce runtime imports of `@buzz/author` or `react`.
2. **Feature-detect new host APIs:** Guard optional `ctx.ui`, `ctx.host`, and
   `ctx.conversation` methods with runtime checks and keep clean fallbacks for
   older hosts and minimal test contexts.
3. **Preserve manifest & bundle invariants:** Keep `manifest.json` compliant
   with Buzz API v1 (no `version` field or unsupported keys) and keep
   `plugin.js` a single unminified ES module with zero runtime imports.
4. **Update tests and fakes:** Extend `test/helpers/fake-buzz-ctx.ts` with any
   new host capabilities, add focused unit/integration tests covering both the
   new Buzz behavior and older-host fallbacks, and update
   `test/build-contract.test.ts` if `manifest.json` changed.
5. **Update `PRODUCT.md`:** Per `AGENTS.md`, record any user-facing feature,
   workflow, default behavior, or UX design decision in `PRODUCT.md` without
   adding deep technical details.

### 6. Verify, Rebuild, and Reload

Run the full verification and reload sequence:

```sh
pnpm run typecheck
pnpm test
pnpm run test:contract
buzzodz plugin reload com.iloveitaly.antigravity
```

- Confirm all test suites pass and `plugin.js` is freshly rebuilt.
- Confirm `buzzodz plugin reload` succeeds cleanly (if `manifest.json` changed
  host permissions, note whether Buzz requires an in-app **Update** / reinstall).
- Leave git commits to the user unless they explicitly ask to commit.
