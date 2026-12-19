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
capabilities external plugins can actually use, immediately adopt beneficial and
version-keeping updates, verify and reload the plugin, commit and push the
changes, and report the full 4-section summary.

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
3. **Audit multiplayer & community-access progress (always required):**
   Check both the release diff (`src/features/agents/owner-attestation.ts`,
   `src/features/agents/runner.ts` `mayDirect`/`takesAsMention`,
   `src/features/agents/agent-share.ts` `respond_to`, `AgentType.protection`,
   and kind-30181 grants/`shared` agent flows) **and** upstream GitHub
   issues/PRs (see Section 4 of
   [references/buzz-contract-surfaces.md](./references/buzz-contract-surfaces.md))
   for any progress on allowing other community members to mention, wake, or
   share local/external agents.

### 3. Filter External-Safe APIs from Bundled-Only and CLI Traps

Before adopting any new capability, verify two boundaries:

1. **External vs. bundled plugin access:** Many fields on `AgentType`, `Host`,
   and `PluginManifest` are restricted to bundled plugins at runtime. Always
   verify in Buzz's TypeScript host (`this.bundled(...)`) and Rust backend
   (`src-tauri/src/` checks like `revision != "bundled"` or private Tauri
   `invoke(...)` commands) that an external plugin can actually call the full
   end-to-end flow (not just render settings UI for secrets it cannot read).
2. **Local `buzzodz` manifest compatibility:** Before adding a new key to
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

### 4. Triage Findings and Adopt Beneficial Updates Immediately

Categorize findings into four clear sections:

1. **Adopted in This Plugin** — Concrete API upgrades, vendored type syncs
   (to keep `types/buzz-author.d.ts` current with the target Buzz version), UI
   alignments, or bug fixes that are clearly beneficial or keep the plugin up
   to date with the latest Buzz release.
2. **Free Improvements Inherited Automatically** — Host, runner, activity-bubble,
   or MCP fixes that improve this plugin with zero code changes.
3. **Not Applicable or Bundled-Only** — Explicitly list tempting upstream
   features that are bundled-only (with the exact reason) or unrelated to an
   agent harness, so the user knows they were evaluated and intentionally skipped.
4. **Multiplayer & Shared-Agent Access Watchlist** — Always report whether the
   release or tracked upstream GitHub issues/PRs (`#3369`, `#5441`, `#5307`,
   `#2334`, `#4028`, plus any newly opened/merged ones) changed who can
   mention, wake, or access local/external agents in shared channels, and
   whether any action is unlocked for Antigravity.

Unless the user asks for an audit-only report or an update involves a major
behavioral/product tradeoff (such as publishing new chat messages or changing
manifest host permissions), **implement the beneficial and version-keeping
updates from bucket 1 immediately** (Steps 5–6), commit and push them, and
present the 4-section summary once verified and reloaded. Only pause for
confirmation on optional or product-tradeoff items.

### 5. Implement Beneficial & Version-Keeping Changes

When implementing (default behavior unless the user asked for an audit only):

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

### 6. Verify, Rebuild, Reload, Commit, and Push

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
- Automatically stage and commit all sync changes using a conventional commit
  message (e.g., `feat: align plugin with Buzz Desktop 1.0.X`), then push to
  the configured git remote (`git push`). If no git remote is configured yet,
  report that the commit succeeded locally and `git push` was skipped due to a
  missing remote.
