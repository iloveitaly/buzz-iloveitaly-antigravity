# Buzz Upstream Contract Surfaces & Commands

Reference guide for inspecting `block/buzz-app` between two release tags
(`<from-tag>` and `<to-tag>`).

## 1. Quick Inspection Commands

List recent stable releases:
```sh
gh release list --repo block/buzz-app --limit 30 | grep -v "Pre-release" | head -n 10
```

List commit subjects between tags:
```sh
gh api "repos/block/buzz-app/compare/<from-tag>...<to-tag>" \
  --jq '{total_commits, commits: [.commits[] | {sha: .sha[0:8], msg: (.commit.message | split("\n")[0])}]}'
```

Filter commits touching plugin/agent/harness/UI/composer/host surfaces:
```sh
gh api "repos/block/buzz-app/compare/<from-tag>...<to-tag>" \
  --jq '[.commits[] | {sha: .sha[0:8], msg: (.commit.message | split("\n")[0])}]
    | map(select(.msg | test("plugin|agent|harness|acp|composer|transcript|session|steer|queue|model|effort|workspace|folder|skill|step|delivery|activity|ui|host|manifest"; "i")))'
```

Diff a single contract file cleanly between tags:
```sh
gh api "repos/block/buzz-app/compare/<from-tag>...<to-tag>" -H "Accept: application/vnd.github.diff" \
  | awk '/^diff --git a\/docs\/plugin-authoring-guide\.md /{flag=1} /^diff --git / && !/^diff --git a\/docs\/plugin-authoring-guide\.md /{flag=0} flag'
```

Fetch a file directly at a specific release tag (avoids compare's 300-file cap):
```sh
gh api "repos/block/buzz-app/contents/<path>?ref=<to-tag>" --jq '.content' | base64 -d
```

Inspect a single commit's full message and changed files:
```sh
gh api "repos/block/buzz-app/commits/<sha>" \
  --jq '{msg: .commit.message, files: [.files[] | {filename, status, additions, deletions}]}'
```

## 2. Canonical Upstream Files to Check

| Upstream path in `block/buzz-app` | What to look for | Local counterpart |
| --- | --- | --- |
| `docs/plugin-authoring-guide.md` | Author-facing docs for new capabilities, capability markers, manifest rules, UI controls | `types/buzz-author.d.ts`, `PRODUCT.md` |
| `src/plugins/api.ts` | `PluginManifest` fields (`minBuzzVersion`, `updates`, `host` grants) and `PluginModule` | `manifest.json`, `types/buzz-author.d.ts`, `test/build-contract.test.ts` |
| `src/plugins/author.ts` | Exact type barrel exported to external plugins via `@buzz/author` | `types/buzz-author.d.ts` |
| `src/features/agents/types.ts` & `service.ts` | `AgentType`, `Delivery`, `AgentHandle`, `SessionControls`, `SessionUsage`, `AgentModelSettings`, `AgentSettingsProposalSupport` | `src/index.tsx`, `src/config.ts`, `src/runner.ts`, `src/usage.ts` |
| `src/features/agent-harness/kit.ts` | `HarnessKit` (`conversation`, `systemPrompt`, `turnPrompt`, `standalonePrompt`, `tools`, `reply`) | `src/runner.ts`, `src/prompt.ts`, `src/standalone.ts` |
| `src/features/host/service.ts` | `Host`, `HostProcessOptions`, `HostProcess`, `HostMcpServer`, file APIs (`listFiles`, `readFile`, `stat`) | `src/acp-bridge.ts`, `src/sops-completion.ts`, `src/workspace-inspect.ts` |
| `src/features/plugin-ui/contract.ts` | `PluginUi` controls (`Select`, `SettingsGroup`, `SwitchPreferenceRow`, `PreferenceRow`, `Accordion`, `Badge`, `EmptyState`, `Menu`, `toast`) and markers (`menuItemKinds`) | `src/ui.tsx`, `src/transcript.tsx` |
| `src/features/conversation/contracts.ts` | `ComposerCompletion` (`endKeys`, `style`), `ComposerTool`, `DetailsPolicy`, `SendGate`, accessories | `src/sops-completion.ts`, `src/index.tsx` |
| `src/bundled/acp/` & `src/bundled/claude-code/` | Reference implementations for ACP sessions, `CreateConfiguration`, `readModelSettings`, `settingsProposal`, `usage`, steering, and prompts | `src/runner.ts`, `src/ui.tsx`, `src/prompt.ts` |

## 3. Known Bundled-Only & Compatibility Checks

Always re-verify these in the target tag's source in case Buzz later opens them
to external plugins:

- **Per-agent env vars (`secrets: ["agent-env"]`):** Check `src-tauri/src/agent_env.rs` (`for_spawn`) for `revision != "bundled"` and `src/bundled/agents/AgentDetails.tsx` for `OWN_ENV_TYPES`.
- **Per-agent MCP servers (`AgentType.mcpServers`):** Check `src/features/agents/mcp-servers.ts` (`mcpValues`) to see whether secret header/env retrieval still requires private Tauri `invoke("agent_mcp_env_values")` or bundled-only `mcpSlots`.
- **Host file writes & managed processes:** Check `src/features/host/service.ts` for `this.bundled(...)` guards (`writeFile`, `copyFile`, `removeFile`, `envFolder`, `managed`, `chosen`).
- **Local `buzzodz` manifest parser:** Check `strings "$(command -v buzzodz)" | grep -i "<key>"` before adding any newly introduced `manifest.json` field so `buzzodz plugin reload` does not reject the manifest.
