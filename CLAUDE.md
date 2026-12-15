# CLAUDE.md

## Overview
MCP server (Streamable HTTP, stateless) that scrapes Instagram through a stealth Chromium
(`playwright-extra` + `puppeteer-extra-plugin-stealth`). Deployed with remote-mcp-manager,
which builds it with Nixpacks (`nixpacks.toml`), injects `PORT`/`HOST` and proxies `/mcp`.

## Commands
- Install: `npm install` (+ `npx playwright install chromium` for local runs)
- Build: `npm run build`
- Test: `npm test` (node:test, compiled `dist/**/*.test.js`)
- Run: `npm start` (after build) or `npm run dev`
- Lint: none configured; CI (job `ci`) runs `npm run build` (strict tsc) and `npm test`

## Structure
See `docs/how-it-works.md` (files, endpoints, safeguards) and `docs/install.md` (deployment).

## Conventions
- TypeScript strict, ES modules, Node 22 (`.nvmrc`, also read by remote-mcp-manager).
- Logs go to stderr (`console.error`).
- Every Instagram call goes through `instagramBrowser.run` (serial, paced, bounded, timed out).
  Keep any new long-lived resource bounded.
- New env vars: add them to `config.ts`, `.env.example` and the docs in the same change.

## Gotchas
- The stealth plugin does not patch the tab Chromium opens at launch: always use `context.newPage()`.
- Data comes from the web client's GraphQL queries (`src/queries.ts`, how in `docs/how-it-works.md`);
  Instagram rotates `doc_id`s, so capture the live traffic before changing data access.
- Do not add HTTP routes for files: remote-mcp-manager proxies only the MCP path.

## Git workflow

```
feat/* ─┐
fix/*  ─┴─► development ──(release PR)──► main
                            hotfix/* ───► main
```

- `main` holds released code and is the default branch; `development` is the integration branch.
  Both are protected: no deletion, no force push, no direct commits. Changes land only through
  PRs with green CI.
- New work: branch from `development` as `feat/<topic>` or `fix/<topic>` and open the PR against
  `development` (also for Claude Code worktrees and cloud sessions; never `claude/*`).
- Urgent production fix: `hotfix/<topic>` from `main`, PR into `main`. CI merges `main` back into
  `development` afterwards.
- Release: PR from `development` to `main`, merged with a merge commit.
- CI (`.github/workflows/ci.yml`, job `ci`) runs build and tests on every push and PR.
- Versioning is automatic (`.github/workflows/version.yml`, version in `package.json`): merge into
  `development` bumps Z; `development` → `main` bumps Y and resets Z; `hotfix/*` → `main` bumps Z;
  bumps on `main` are tagged `vX.Y.Z`. X only by hand. Needs the `DEPLOY_KEY` secret. Never edit
  versions otherwise and leave `version-bot` commits alone.
