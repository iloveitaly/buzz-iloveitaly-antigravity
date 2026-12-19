# Agent Instructions

## Product Documentation

- Maintain [PRODUCT.md](./PRODUCT.md) as the source of truth for overall product goals, feature set, user-facing workflows, and product/UX design decisions.
- Whenever a change introduces, modifies, or removes a user-facing feature, workflow, default behavior, non-goal, or product/business-level decision, update `PRODUCT.md` in the same change.
- **Keep `PRODUCT.md` free of deep technical details.** Do not document internal implementation mechanics, file/function names, wire protocols, or low-level code architecture there; focus on *what* the product does, *how* users experience it, and *why* product decisions were made.

## Repository Conventions & Verification

- After code changes, run:
  ```sh
  pnpm run typecheck
  pnpm test
  ```
- `plugin.js` is the built single-file unminified ES module bundle (built via `pnpm run build` / `pnpm test`). Keep `manifest.json` compliant with Buzz API v1 (no unknown keys such as `version`) and verify with `pnpm run test:contract`.

## Git Workflow

- Always stage, commit (using conventional commit messages), and push your changes after completing and verifying work—including any rebuilt `plugin.js` and `PRODUCT.md` updates. If no git remote is configured, commit locally and report that `git push` requires a remote.
