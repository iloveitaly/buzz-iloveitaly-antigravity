# Buzz Antigravity (`com.iloveitaly.antigravity`)

Run local [Google Antigravity](https://antigravity.google/) (`agy acp --process-per-session`) agents inside **Block Buzz Desktop**, with first-class support for binding **each Buzz agent instance to its own working directory (`pwd`) and custom `AGENTS.md`**.

Adapted from [Void Labs' `buzz-antigravity`](https://github.com/Void-Labs-EU/buzz-antigravity) (MIT).

---

## How Multi-`pwd` `AGENTS.md` Agents Work in Buzz

In Buzz's plugin architecture, **you install this plugin once**, and it registers the **Antigravity** agent type (`com.iloveitaly.antigravity/antigravity`). From that single installed plugin you can create **as many separate Buzz agents as you want** — each with:

- Its own Buzz identity, channels, DMs, and Solo chats
- Its own isolated `agy acp --process-per-session` process and conversation sessions
- Its own **Workspace directory (`pwd`)** selected right in the **Create Agent** dialog (or **Settings → Runtime**), with live `AGENTS.md` detection
- Independent per-agent toggles for **Minimal Buzz prompt** and **Skip default `agy` customizations** (`--include-default-customizations=false`)

When a turn runs, Buzz spawns `agy acp --process-per-session` with `cwd` set to that agent's `pwd` and passes `cwd` on `session/new`, `session/resume`, and `session/load`. Antigravity automatically discovers and loads `<pwd>/AGENTS.md` (plus `<pwd>/.agents/` rules and skills), so two agents pointed at two different `pwd` folders operate with completely different personas, workflows, and instructions.

---

## Prerequisites

1. **Buzz Desktop** (macOS `/Applications/Buzz.app`, or Linux/Windows desktop builds).
2. **Google Antigravity CLI (`agy`)** on your `PATH` and signed in:
   ```sh
   agy --version
   # If not signed in yet:
   agy acp --login
   ```
   *(Or start Buzz with `GEMINI_API_KEY` set in its environment.)*
3. **Node 22+** and **pnpm** (to build `plugin.js` from source).
4. **Rust / Cargo** (only if installing via the `buzzodz` CLI).

---

## CLI Installation into Buzz Desktop (`buzzodz`)

Buzz ships a dedicated plugin management CLI called `buzzodz` (from `crates/plugin-manager` in `block/buzz-app`).

### 1. Install `buzzodz` (one-time)

Install the **release** `buzzodz` binary so it defaults to your installed Buzz Desktop profile (`~/Library/Application Support/xyz.block.buzz.desktop`):

```sh
cargo install --path /Users/mike/Projects/agents/buzz-app/crates/plugin-manager --bin buzzodz
```

Or from GitHub if you don't have `buzz-app` cloned locally:

```sh
cargo install --git https://github.com/block/buzz-app buzzodz-plugins --bin buzzodz
```

> **Note on `just cli` vs `buzzodz`:** Running `just cli` inside `buzz-app` uses a **debug** build (`cargo run`), which targets `~/Library/Application Support/xyz.block.buzz.desktop.dev` instead of the installed app's `xyz.block.buzz.desktop`. Use the release `buzzodz` binary installed above, or pass `--home "$HOME/Library/Application Support/xyz.block.buzz.desktop"` explicitly.

### 2. Build, Install, and Enable the Plugin via CLI

```sh
cd /Users/mike/Projects/agents/buzz-iloveitaly-antigravity
pnpm install
pnpm run build

# Install the plugin folder (new plugins start disabled by default)
buzzodz plugin install /Users/mike/Projects/agents/buzz-iloveitaly-antigravity

# Enable it
buzzodz plugin enable com.iloveitaly.antigravity

# Verify installation and enabled state
buzzodz plugin list
```

### 3. Reloading, Signing, and Uninstalling via CLI

- **Reload after editing `src/`:**
  ```sh
  pnpm run buzz:reload
  # Equivalent to: pnpm run build && buzzodz plugin reload com.iloveitaly.antigravity
  ```
  *(If you edit `manifest.json`, reload may refuse host-access changes; re-install or click **Update** in Buzz Settings → Plugins.)*
- **Optional signing** (only needed if you launch Buzz with `BUZZ_REQUIRE_PLUGIN_SIGNATURES=1`):
  ```sh
  buzzodz plugin sign .
  ```
- **Disable or remove:**
  ```sh
  buzzodz plugin disable com.iloveitaly.antigravity
  buzzodz plugin remove com.iloveitaly.antigravity
  ```

### GUI Fallback (without `buzzodz`)

1. Run `pnpm install && pnpm run build` in `/Users/mike/Projects/agents/buzz-iloveitaly-antigravity`.
2. Open **Buzz Desktop → Settings → Plugins → Manage plugins → Add → Browse**.
3. Select `/Users/mike/Projects/agents/buzz-iloveitaly-antigravity` and click **Install**, then enable **Antigravity**.

---

## Example Multi-`pwd` `AGENTS.md` Setup

Create two separate workspace directories with distinct `AGENTS.md` files:

```sh
mkdir -p ~/agents/reviewer ~/agents/writer

cat <<'EOF' > ~/agents/reviewer/AGENTS.md
# Code Reviewer
You are a strict, security-focused code reviewer.
Always inspect git diffs carefully and report concrete risks with file and line references.
EOF

cat <<'EOF' > ~/agents/writer/AGENTS.md
# Technical Writer
You are a concise technical writer.
Turn rough engineering notes into clear documentation without inventing unsupported claims.
EOF
```

Then in **Buzz Desktop**:

1. Click **New Agent → Antigravity**.
2. Name the first agent **Reviewer**, set **Workspace directory (`pwd`)** to `~/agents/reviewer` (the dialog immediately verifies `Found AGENTS.md`), optionally enable **Minimal Buzz prompt** and **Skip default agy customizations**, and save.
3. Click **New Agent → Antigravity** again.
4. Name the second agent **Writer**, set **Workspace directory (`pwd`)** to `~/agents/writer`, and save.

Each agent now runs its own `agy acp --process-per-session` process in its own `pwd` with its own `AGENTS.md`.

---

## Configuration Reference

| Setting | Default | Where | Description |
| --- | --- | --- | --- |
| **Workspace directory (`pwd`)** | `~/.buzz` | Create Agent & Settings → Runtime | Absolute (`/...`) or home-relative (`~/...`) directory passed as `cwd` to `agy acp` and ACP sessions. Changing it starts fresh sessions in the new folder. |
| **Minimal Buzz prompt** | `false` | Create Agent & Settings → Runtime | When enabled, skips Buzz's full `kit.systemPrompt` and injects only minimal identity, `pwd`, and `buzz` MCP routing instructions so `<pwd>/AGENTS.md` fully owns persona and behavior. |
| **Skip default `agy` customizations** | `false` (`includeDefaultCustomizations: true`) | Create Agent & Settings → Runtime | When enabled, passes `--include-default-customizations=false` to `agy acp` so global `~/.gemini/config` rules/skills are excluded. |
| **Sandbox (`--sandbox`)** | `false` (Full access) | Create Agent & Settings → Runtime | Off by default (Full access) so custom `AGENTS.md` workflows can run local tools and network commands freely. Enable to pass `--sandbox` to `agy acp`. |
| **Session scope** | `thread` | Settings → Runtime | `thread` keeps one ACP session per thread; `channel` shares one ACP session across the channel. |
| **Model & Thinking** | Account default | Create Agent / Settings → Identity / Harness defaults | Dynamically discovered from `agy acp` (with `agy models` TSV fallback). |
| **Instructions** | `""` | Create Agent & Settings → Identity | Optional per-agent instructions appended alongside `<pwd>/AGENTS.md`. |

---

## Development & Testing

```sh
pnpm install
pnpm run typecheck      # Strict TypeScript checks (src + test)
pnpm run build          # Typecheck + build unminified single-file plugin.js
pnpm test               # Build + run offline unit & contract test suite
pnpm run test:contract  # Verify manifest.json, icon.png, plugin.js bundle, and audit rules
pnpm run test:live      # Opt-in live smoke test against your local agy binary
```

Note on `manifest.json`: Buzz API v1 rejects manifests containing unknown keys (including `version`), and `plugin.js` must be a single unminified ES module with zero runtime imports using classic `React.createElement` via `ctx.react`.
