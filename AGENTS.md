# AGENTS.md — working on the Mia repo

## Run tests through Mia Lab

- From the repository root use Node 22 and `npm run lab` for the dashboard,
  `npm run lab:list` for suite IDs, and `npm run lab -- run <suite-id>` for a focused run.
  Use `npm run test:quick` before submitting changes and `npm test` for all available suites.
- Every test must belong to exactly one suite. Add related cases to an existing
  test file or group in `lab/registry/groups.json`. Keep shared fixtures under
  `lab/suites/`. Isolate tests needing a different OS, external service, display,
  credentials or persistent state in an explicit adapter with a prerequisite.
- Run `npm run lab:check` before committing. Unregistered, deleted and duplicate
  tests fail CI. Discovery alone must never authorize execution. Use the same
  registry and runner for CI, package scripts and the dashboard.
- Report blocked suites and skips separately. Use disposable profiles and keep
  evidence, logs and secrets out of Git. See [Mia Lab](lab/README.md) for setup.

For anyone developing Mia, human or AI agent. This repo is public, history
included.

This file is for developing Mia. It is not the workspace `AGENTS.md` that the
app writes into the user's Mia workspace (`backend/miaos-workspace.js`).

## Secrets

- No API keys, tokens, signing secrets, customer data, or `.env` contents
  anywhere in the repo: code, comments, docs, tests, or commit messages.
- AI agents never see secret values. When a task needs a secret at runtime,
  use it in-process from its store without printing it, or hand the task to
  a human.
- Public identifiers (Clerk publishable key, issuer, JWKS public key, Mia
  Router endpoint) are committed on purpose; they do nothing without a
  signed-in user.
- The pre-commit hook (`.githooks/pre-commit`) scans for leaks. Never bypass
  it with `--no-verify`.

## How we work

- **No AI attribution** in commits, PRs, or comments.
- **Check GitHub commit identity before committing or pushing.** In this repo,
  a wrong numeric prefix in a `@users.noreply.github.com` email made GitHub
  attribute Luis's release commits to another account even though the author
  name said Luis. Check `git var GIT_AUTHOR_IDENT` and
  `git var GIT_COMMITTER_IDENT`; the numeric prefix must be the GitHub account
  ID of the intended author. Check for repository-local overrides with
  `git config --show-origin --get user.email`. Stop and correct a mismatch
  before committing. Do not rewrite published commits or tags as a routine
  identity fix.
- **Evidence before claims.** Don't say "fixed" or "works" until you've run
  it. Say what you tested and what you didn't.
- **Test in dev mode before building.** `scripts/dev_mode.sh` runs the app
  from the checkout. Building a release to find a bug costs 20+ minutes.
- Engineering and product practices live in `operations/`.

## Dev mode vs installed app

| | Dev mode (`scripts/dev_mode.sh`) | Installed `/Applications/Mia.app` |
|---|---|---|
| Data | `~/.miaos` | `~/Library/Application Support/Mia` |
| Bots | `backend/bots` (git-ignored) | `.../Mia/bots` |
| Hermes runtime | `~/.miaos/hermes` | copy in `.../Mia/hermes/hermes-agent` |
| Clerk | production (same as the app) | production |

- Dev mode and the installed app share the Hermes port. Quit one before
  starting the other.
- `backend/bots` holds your personal bots when running from the checkout.
  Never commit it. `bots-catalog/` (repo root) holds the public store
  templates and is tracked.
- Mia Router accepts only **production** Clerk sessions. A test-instance
  sign-in gets "invalid session token".
- Never run `scripts/clean_slate_mac.sh --apply` on a machine with real data:
  it wipes `~/Library/Application Support/Mia`.

## Rules learned the hard way

- **The bots folder is the source of truth.** Each bot's folder (`AGENTS.md`,
  schedule) wins over the database copy. No bots folder means 0 bots: create
  it and continue, never crash. Mia's own agent is not a bot and is always
  present.
- **Hermes is pinned** in `scripts/hermes-release.env` and patched at install
  by `scripts/hermes-*.patch`. A new patch must apply cleanly to the pinned
  commit and go into all three installers (`install-local-mac.sh`,
  `install-local.sh`, `install-runtimes-win.ps1`). Upstream fixes go to
  NousResearch/hermes-agent as a PR, tested per their contributing guide;
  Mia carries the patch until upstream merges.
- **Check what the pinned Hermes accepts.** A field Mia sends that Hermes
  rejects (e.g. `artifact_workspace` on `session.create`) breaks every bot
  chat. After changing Hermes calls, test a real bot chat, not just Mia's
  agent.
- **Signed vs unsigned is not the same as pinned.** The installed app copies
  Hermes out of the bundle, and a signed app refuses native modules stamped by
  another team. The copy is refreshed whenever the app build changes; keep it
  that way.
- **Signed builds can need things ad-hoc builds don't.** The Touch ID passkey
  keychain group needs an embedded Developer ID provisioning profile plus
  application and team identifiers in the signature, or macOS kills the app
  at launch. Ad-hoc builds skip it, so the breakage appears only in the next
  signed build.
- **Mia can do whatever a bot can.** Bots get a narrow tool list, and we
  add one safe capability at a time when a bot hits a real limit. Any such
  capability (e.g. adding a Google Sheets tab) must also be added to Mia's own
  agent in the same change. Only the bot boundary itself (no
  instruction-file edits) stays bot-only; the ghost-cli-first browser guard
  applies to every profile with a terminal, Mia's included. Hermes' gateway
  reads a profile's tools from `platform_toolsets.cli`, not top-level
  `toolsets`, and Mia does not set it: every profile (Mia, bots, Google)
  runs with Hermes' full default toolset. That is a deliberate choice
  (2026-09-29); the top-level lists are not enforced.
- **Passkeys:** Touch ID passkeys created in Mia work. iCloud Keychain
  passkeys need Apple's browser public-key credential entitlement plus native
  code; Electron doesn't ship Chrome's passkey UI. USB security keys don't
  work yet. All three come from one native Apple passkey integration.

## Official releases (Linux only)

Linux x86-64 is the only official release target. Mac and Windows installers
remain in historical releases but receive no new builds or update feeds. Do
not request Mac signing access or block a Linux release on Mac/Windows checks.

1. Merge reviewed changes, then freeze the exact `main` commit for the release.
2. Test the affected flows on Linux with an isolated profile. A container
   startup alone does not prove signed-in interactive behavior.
3. Bump the version in `macos/package.json` and update `CHANGELOG.md`. The
   directory name is historical; this package version still controls Linux.
4. Build a fresh Ubuntu `.deb` from the frozen commit using the pinned runtimes.
   Verify package permissions, version, SHA-256, SPDX metadata, and that no
   credentials or personal data entered the package.
5. Obtain the independent Daybreak source and artifact review, then publish
   only after the release gates and owner approval. Verify the public Linux
   download, checksum, and installed app afterward.
6. Before making a Linux-only release GitHub Latest, address old Mac/Windows
   clients and website links that expect their platform update feeds or files
   on Latest. A Linux prerelease can leave the previous Latest intact.
