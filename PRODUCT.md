# Buzz Antigravity — Product & Design Overview

> This document tracks the product goals, core feature set, and product/UX design decisions for **Buzz Antigravity** (`com.iloveitaly.antigravity`). Deep technical and implementation details intentionally live outside this document.

---

## 1. Product Vision & Goals

**Buzz Antigravity** brings local Google Antigravity coding agents natively into **Block Buzz Desktop** as first-class workspace members.

Core goals:
- **One plugin, many specialized agents:** Install the plugin once and spin up as many distinct Buzz agents as needed, each anchored to its own local working directory (`pwd`) and `AGENTS.md` persona/instructions.
- **Native Buzz ergonomics:** Agents feel like built-in Buzz agents—supporting channels, threads, DMs, Solo chats, live activity bubbles, transcripts, usage & today's spend reporting, session controls, composer completions, automatic update notices, and Buzz 1.0.23 native design-system controls.
- **Local-first control & transparency:** Everything runs locally via the user's signed-in Antigravity CLI without storing API keys in Buzz, and users always have clear visibility into what each agent is doing.

---

## 2. Core Feature Set

### Multi-Workspace & `AGENTS.md`-Driven Personas
- Each agent is configured with its own local workspace directory (`pwd`) during creation or in **Settings → Runtime**.
- Live `AGENTS.md` detection and preview confirms that an agent is pointed at the right folder before or after saving.
- Individual conversations can optionally be assigned their own conversation folder (such as a separate git worktree), allowing multiple branches/worktrees to stay active side by side under one agent. When a workflow or message opts into missing-folder recovery after a worktree is cleaned up, the turn falls back cleanly to a fresh session in the agent's primary workspace without disturbing the original folder's saved session.

### Prompt & Customization Isolation
- **Minimal Buzz prompt (opt-in):** Strips Buzz's full default persona/prompt scaffolding down to minimal identity and messaging routing so `<pwd>/AGENTS.md` fully owns how the agent behaves.
- **Skip default customizations (opt-in):** Excludes global user-level Antigravity rules and skills so a workspace's own `AGENTS.md` and local rules operate cleanly in isolation.

### Workspace-Scoped `sops/` Autocomplete
- Typing `sops/` in the Buzz composer surfaces Markdown SOP files from the addressed agent's workspace, complete with short summaries and Buzz's native mention/skill-style picker popup.
- Suggestions stay strictly scoped to a single addressed Antigravity agent and are never merged across different agents.

### Conversation Continuity, Session Controls, Usage & Activity Transcripts
- Conversations persist across turns (scoped per **thread** by default, or per **channel** when configured).
- Supports Buzz's native session controls: **Stop** (interrupt active or queued work, including from another device or the end-of-chat typing bubble), **New session** (start fresh without deleting chat history), and **Compact** (compress long-running context).
- Provides a per-agent **Activity** view showing live and historical turns per conversation, with clickable conversation links inside transcripts and isolated activity lookup for routed subthread invocations.
- Reports per-session token usage (for both conversations and standalone watch/timer runs) to Buzz's Usage view and the composer's **Today** spend indicator whenever Antigravity reports token counts, without spawning background processes.
- Cooperates with Buzz's shared process limit by automatically releasing the longest-idle Antigravity session when another waited-on turn needs room, and asking idle sessions to yield when starting a user-requested turn.
- Retains full private-chat sidebar workspace tools in DMs and private Solo chats, and clearly surfaces output-token or turn-limit stops when a turn ends before posting a reply.
- Long detailed replies from Antigravity agents expand in full by default in conversations so users can read them immediately without clicking "Show more" (while still honoring manual folding).
- Recovers cleanly from expired local Antigravity sign-ins: surfaces sign-in guidance, keeps the interrupted request so Buzz offers to resume it (or resumes it automatically when auto-resume is enabled) once the user signs back in and returns to Buzz, and refreshes the agent session without requiring a Buzz restart.
- Supports Buzz **watches** and **timers** as isolated standalone turns that do not interfere with ongoing chat conversations.

### Dynamic Models, Thinking Levels & Routing
- Discovers available models and thinking levels directly from the user's local Antigravity installation.
- Defaults to **Gemini Helium (High)** out of the box, with overrides supported at the provider-wide, per-agent, and per-message composer levels (carried stickily through a conversation), plus unified New Agent configuration rows and Buzz model-routing selections.
- Exposes model and thinking settings cleanly for agent inspection and settings-change proposals from other Buzz agents and workflows.

### Follow-Up Messages: Steer vs. Queue & Visual Cues
- **Steer by default:** Sending a follow-up message while an agent is actively working steers the active turn immediately—even if other messages are already queued behind it—provided the runtime settings (model, thinking level, workspace, sandbox, and prompt flags) still match the active turn. Still-queued messages stay isolated from the steering prompt and run next in FIFO order once the active turn completes.
- **One-keystroke thread queue toggle (`Ctrl+Q`):** While typing inside a thread where an Antigravity agent is actively working, press **`Ctrl+Q`** (rebindable in Buzz **Settings → Keyboard Shortcuts**) to arm queuing for the next message you send.
  - **Armed-only Queue pill:** Hidden while in default steer mode; once toggled on, a clickable **`Queue ×`** pill appears right beside the **Send** button to confirm the next message will queue instead of steering. Press `Ctrl+Q` again or click the pill to switch back to steering.
  - **Scoped & self-clearing:** Only activates inside threads while an Antigravity agent is actively working, disarms automatically as soon as your message is queued or the active turn finishes, and cannot be consumed by another person's message in a shared thread.
- **Explicit prefix fallback (`/queue` or `/q`):** Prefixing a message with `/queue` or `/q` (at the start of the message or immediately after a leading `@Agent` mention) also forces queuing—useful outside desktop threads or from mobile—and the leading prefix is stripped before the agent sees the message.
- **Automatic queueing & ordering:** Follow-ups that change model/thinking/runtime settings relative to the active turn queue automatically behind it in strict FIFO order alongside any explicitly queued messages.
- **In-chat visual cues:** Ephemeral per-message activity bubbles distinguish state directly beneath each user message:
  - **Queued:** `Queued · waiting for current turn` (or `Queued · #2 in queue`, updating dynamically as earlier items finish or are stopped), transitioning to `Starting` once dequeued.
  - **Steering:** `Steering` immediately upon handoff, transitioning cleanly into live agent activity (`thinking`, tool calls, `writing reply`) on the next update.
  - Each queued message remains individually stoppable without cancelling the active turn.

---

## 3. Product & UX Design Decisions

### Steer by default; `/queue` and `/q` to queue
- **Decision:** Follow-ups steer the active turn by default; users opt into queueing per message with `/queue` or `/q`.
- **Rationale:** In live chat collaboration, mid-turn clarifications, corrections, and pivots are the most frequent follow-ups. Explicit `/queue` / `/q` covers the "do this next once you're done" case without forcing users to wait until the agent goes idle before typing their next task.

### Armed-only `Ctrl+Q` thread toggle alongside `/queue` / `/q` prefix fallback
- **Decision:** Provide **`Ctrl+Q`** (rebindable in Buzz Settings) to toggle next-message queuing inside active threads with an armed-only **`Queue ×`** pill beside Send, while keeping `/queue` and `/q` prefixes as a fallback.
- **Rationale:** Pressing `Ctrl+Q` while typing avoids prefixing message text or accidentally triggering Buzz's `/` command autocomplete, and keeping the pill hidden until armed avoids adding composer clutter during normal steering. Keeping `/queue` and `/q` ensures queueing still works from top-level chats, mobile, or older Buzz Desktop builds.

### Ephemeral activity bubbles over emoji reactions for Queue/Steer cues
- **Decision:** Communicate queued vs. steering status through Buzz's ephemeral per-message activity bubbles rather than emoji reactions.
- **Rationale:**
  - Ephemeral bubbles appear instantaneously, display live queue position, stay visible for the entire time a message is waiting, and pair natively with the per-message Stop control.
  - Emoji reactions publish persistent Nostr events visible to everyone in shared channels, add relay/audit-log noise for transient transport state, and introduce async cleanup edge cases.
  - If a persistent scrollback marker for steered messages is ever needed in the future, it should only be introduced as an explicit opt-in setting rather than default behavior.

### Auto-expand long Antigravity replies by default
- **Decision:** Long detailed messages authored by Antigravity agents open in full by default in channels, DMs, and Solo chats, while leaving human and non-Antigravity messages untouched.
- **Rationale:** Coding-agent responses (plans, diffs, test summaries) are usually meant to be read immediately in chat rather than hidden behind a collapsed preview; users can still fold any message manually.

### Full access by default with opt-in per-agent OS sandbox
- **Decision:** Default new agents to **Full access** (unsandboxed) and offer an explicit **Sandbox** toggle per agent.
- **Rationale:** Workspace-driven `AGENTS.md` workflows routinely rely on local tooling, git, builds, and network access. Defaulting to Full access avoids silent breakage out of the box while keeping OS-level sandboxing one toggle away for untrusted or restricted workflows.

### Strict per-agent isolation
- **Decision:** Keep workspaces, conversation sessions, and `sops/` suggestions strictly isolated per agent.
- **Rationale:** Users run multiple Antigravity agents specifically to separate roles and repositories; merging context or SOPs across agents would leak instructions between unrelated projects.

---

## 4. Non-Goals & Boundaries

- **Desktop-local only:** This plugin runs the user's local `agy` CLI (optimized for Buzz Desktop 1.0.23+ with graceful fallbacks on older hosts) and does not target web-only or hosted execution environments.
- **No credential storage:** Buzz never collects or stores Antigravity or Gemini API keys; authentication lives with the user's local CLI environment.
- **No protected-agent containment claim:** Because Antigravity executes as an external local harness, it refuses Buzz's native protected-agent mode rather than offering weak or misleading containment.
