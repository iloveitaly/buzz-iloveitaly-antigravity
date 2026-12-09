# Multiplayer Control (Shared Channels)

Status: **Blocked / Waiting on upstream `block/buzz-app` (PR #5071)**  
Last updated: 2026-12-08  
Conversation: [3b6147c2-4941-41a9-bf62-85ab8dc08bde](conversation://3b6147c2-4941-41a9-bf62-85ab8dc08bde)

## 1. Goal

Allow owner-approved teammates to `@mention` a local Antigravity agent running on the owner's machine in **shared channels (public or private)** and have the agent execute work for them natively—without modifying Buzz Desktop locally.

**Hard requirement:** Shared channels are the entire point. A DM-only workaround is not tenable.

---

## 2. Current Blocker in Buzz Desktop

On **2026-12-07**, `block/buzz-app` merged commit `69e372ac6` (**PR #5028**, *`fix(agents): let watches hear mentions from people who can't direct the agent`*):

- `AgentRunners.heard()` (`src/features/agents/runner.ts`) and catch-up now enforce a **pre-runner owner gate** (`takesAsMention` / `mayDirect` in `src/features/agents/owner-attestation.ts`) *before* any delivery is queued into `AgentType.run(delivery)`.
- The commit explicitly notes: *"The runner now applies a coarse owner gate before any harness runs. A third-party harness that wanted non-owner mentions would lose them. The product rules say none should."*
- **Impact:**
  - Non-owner `@mentions` in **shared channels** (public or private) and **owner-visible group DMs** are dropped before `run(delivery)` is ever invoked.
  - Only **1:1 DMs** and **owner-hidden group DMs** (`ownerHidden`) still reach `AgentType.run(delivery)` as `mention` triggers.
  - `ctx.agents.deliverMention` (PR #4214 / #4940) does not help: it strictly checks event authorship and drops non-owner messages with `reason: "not-owner"`.
  - Observing shared-channel messages directly via `ctx.relay.snapshot().session.subscribeLive(...)` would bypass Buzz's agent runner completely (losing native typing pulses, `workingUntil`, `step`, `resumes`, and catch-up) and fights an explicit host boundary.

---

## 3. Tracked Upstream Issues & PRs (Subscribed)

All six threads in `block/buzz-app` are subscribed for updates:

- **PR [#5071](https://github.com/block/buzz-app/pull/5071)** (Draft, opened 2026-12-08 by `@JaehunYoon`) — *`feat(agents): configure who can instruct a local agent`*
  - Adds a local, per-agent, per-community policy & native Settings UI (`AgentInstructionAccess.tsx`): **Only me** (default), **Anyone** (channel members), or **Selected people** (allowlist), stored under `buzz.agent.instructions-from.v1:<agentKey>`.
  - Adds `channelInstructions?: true` to `AgentType` (controls Settings UI visibility in `AgentDetails.tsx` and enables host runner admission).
  - Re-opens `takesAsMention()` in `runner.ts` via `host.sharedInstruction(agent, event)` for verified `kind: 9` mentions in confirmed `stream`/`forum` channels where both agent and sender are members (excluding DMs and workflows).
  - Exposes `delivery.sharedInstruction?: () => boolean` so queued turns recheck revocation before starting.
  - Isolates shared sessions per sender (`${channel}/${root}/@instructions/${author}`) and restricts owner-workspace / `self_handoff` tools (`instructionHandle`).
  - **Gap to watch:** As of 2026-12-08, PR #5071 wires `channelInstructions: true` into all five bundled harnesses (`claude-code`, `codex`, `goose`, `pi`, `acp`), **but does not update `src/features/agent-harness/kit.ts` (`HarnessKit`)**.
- **PR [#4919](https://github.com/block/buzz-app/pull/4919)** — *`fix(agents): require owner requests for workspace tools`* (related safety boundary for non-owner turns).
- **Issue [#3369](https://github.com/block/buzz-app/issues/3369)** — *`feat(agents): let an agent choose who may mention-wake it (respond-to anyone/allowlist in the agent editor)`*
- **Issue [#4029](https://github.com/block/buzz-app/issues/4029)** — *`Let an agent accept mentions from specific identities beyond the owner and siblings`*
- **Issue [#4185](https://github.com/block/buzz-app/issues/4185)** — *`Agents: respond-to is owner-only with no way to change it — no UI field, and CLI draft-update --respond-to frames are silently discarded`*
- **Issue [#4182](https://github.com/block/buzz-app/issues/4182)** — *`[Bug] Refused agent mentions leave no explanation for the owner`*

---

## 4. Resume Plan Once Upstream Moves

### Path A — PR #5071 (or follow-up) also wires `delivery.sharedInstruction` into `HarnessKit` (`kit.ts`)
Ideal outcome. Implementation in `buzz-iloveitaly-antigravity` becomes minimal:
1. Update `types/buzz-author.d.ts` with `AgentType.channelInstructions`, `Delivery.sharedInstruction`, and `Delivery.place`.
2. Add `channelInstructions: true` to `ctx.agents.register(...)` in `src/index.tsx`.
3. Recheck `delivery.sharedInstruction?.()` when dequeuing/starting queued turns in `src/runner.ts` (before handoff) so revocations take effect immediately.
4. Keep `extractReferencedSkillPaths` (`src/prompt.ts`) restricted to `event.pubkey === owner`.
5. Verify how `kit.conversation` keys isolated per-sender sessions (`${channel}/${root}/@instructions/${author}`) with `src/bindings.ts`, `src/session-controls.ts`, and `src/transcript.tsx`.
6. Update `PRODUCT.md` and add runner/contract tests.

### Path B — PR #5071 merges *without* updating `HarnessKit` (`kit.ts`)
Still unblocked for shared channels because `channelInstructions: true` re-opens `takesAsMention()` and provides Buzz's native Settings UI (`Only me` / `Anyone` / `Selected people`)—no custom allowlist UI, storage, or Bech32 parser needed:
1. Register `channelInstructions: true` on `AgentType` (`src/index.tsx`).
2. Keep owner turns 100% on native `HarnessKit` (`admittedByKit = true`).
3. When `kit.conversation(delivery, config.scope)` returns `undefined`, check `delivery.trigger.type === "mention"` and `delivery.sharedInstruction?.() === true`; otherwise call `delivery.ignored?.()` and return.
4. Activate the custom non-owner path (`admittedByKit = false`) using the design & edge-case fixes below.

---

## 5. Verified Edge Cases & Implementation Notes (For Path B or Custom Harness Fallback)

Cross-checked against `buzz-app` and `buzz-iloveitaly-antigravity`:

1. **Session keying & isolation:**
   - Decide whether to mirror PR #5071's per-sender isolation (`${channel}/${root}/@instructions/${author}`, preventing cross-user context leakage) or share the thread/channel key (`whole ? channel : "${channel}/${root}"`).
   - If DM support is ever included: `flatChannel` in `buzz-app`'s `service.ts` only returns `true` for `solo` (not `dm`), and returns `undefined` for hidden 1:1 DMs. Query `delivery.agent.query([{ kinds: [39000], "#d": [channel], limit: 1 }])` to detect `["t", "dm"]` and `["name", ...]` so DMs use `whole = true` and `Scope: dm`.
2. **Per-delivery `admittedByKit` tracking for steering & fallback replies (`src/runner.ts`):**
   - Track `admittedByKit` on `TurnSpec`, `activeTurn.steer(...)`, and `currentAdmittedByKit` inside `startTurn`.
   - Without per-delivery tracking, an owner-started turn steered by a teammate (or vice versa) would throw `"This conversation was not admitted by agents.harness"` in `kit.turnPrompt(...)` or `kit.reply(...)`.
   - On `!currentAdmittedByKit` fallback reply (when no answering MCP tool succeeded), publish directly via `currentDelivery.agent.publish({ kind: 9, content: replyText, tags: [...] })` and capture `fallbackReplyMessageId` for `turnTranscript.finish(...)`.
   - Also check `delivery.sharedInstruction?.()` when starting queued turns and inside `tryReopenSession` fallback when rebuilding the prompt.
3. **System prompt & `minimalPrompt` mode (`src/prompt.ts`):**
   - `kit.systemPrompt(...)` does not check `HarnessKit`'s `admitted` WeakMap.
   - When `config.minimalPrompt` is `true`, `buildSystemPrompt` skips `kit.systemPrompt(...)` (and `trust.md`). Append the owner-delegation note to `instructions` *inside* `buildSystemPrompt` so it lands in `<agent-instructions>` in both standard and `minimalPrompt` modes.
   - Keep `extractReferencedSkillPaths` restricted to `event.pubkey === owner`.
4. **Custom turn prompt & cursor parity (when `!admittedByKit`):**
   - Query history via `delivery.agent.query(...)` (executes as the agent):
     - Threaded: `[{ ids: [root], "#h": [channel], limit: 1 }, { kinds: [9, 40002], "#h": [channel], "#e": [root], limit: 200 }]`
     - Channel / DM: `[{ kinds: [9, 40002], "#h": [channel], limit: 13 }]`
   - Use Buzz's `{ seen, threads }` cursor schema (`kit.ts`), filter `item.id !== event.id` and `resumed || item.created_at <= event.created_at`, filter `!since || item.pubkey !== agent.pubkey`, cap at 12 messages, and handle `trigger.resumed` (`since = 0` + `RESUMED_PROMPT`).
   - Match `turn-records.ts`: truncate context message content at `4000` chars, filter `READABLE` tags, strip `sig`/`h`/`auth`/`ms`/`client-id` from `<buzz-event>`, escape `<`/`>`, and optionally resolve `kind: 0` author names (`username` / `display_name`).
5. **Unscoped MCP wrapper defaults (`src/mcp-wrapper.ts`):**
   - Call `ctx.agents.harness.tools(agent, undefined, options)` when `!admittedByKit`.
   - Before forwarding `tools/call`, treat missing or whitespace-only strings as absent and inject defaults:
     - `send`: `channel: conversation.channel`, plus `reply: conversation.root` when `!conversation.topLevel && conversation.root` (unless caller explicitly supplied a different `channel`).
     - `read`: when `channel`, `thread`, and `message_url` are all absent, inject `channel: conversation.channel` (and `thread: conversation.root` when `!conversation.topLevel && conversation.root`).
     - `canvas_get`, `canvas_set`, `canvas_history`, `canvas_restore`, `repo`: inject `channel: conversation.channel` if absent.
   - Consider whether to block owner-only tools (`self_handoff`, workspace tools) on shared turns to match PR #5071's `instructionHandle` safety boundary.
6. **New Buzz Plugin UI primitives (if custom UI is ever needed):**
   - Commits `c8f80e29d` (PR #4907) and `8cbfc8007` (PR #4921) added `ui.IdentityRow`, `ui.SearchField`, `ui.SettingsGroup`, `ui.SwitchPreferenceRow`, `ui.Select`, `ui.Badge`, and `ui.AlertDialog` on `ctx.reflect.get("ui")` (feature-detected via `ui.Select` / `ui.MessageListRow`).
7. **Product docs (`PRODUCT.md`):**
   - Update `PRODUCT.md` in the same change when multiplayer support is added.
