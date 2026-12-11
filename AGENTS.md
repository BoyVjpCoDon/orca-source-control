# AGENTS.md

Rules for anyone (human or AI agent) changing this repository.

VS Code-style Source Control is an Orca plugin (`source-control`): a sidebar that copies VS Code's Source Control view as closely as possible (commit box + Staged/Changes on top, Graph below) for local folders and for workspaces on SSH hosts. It is a fork of rekanara's Git Source Control (see `NOTICE`); the plan and the VS Code reference live in `docs/`.

## Layout

| Path | What it is |
| --- | --- |
| `orca-plugin.json` | Manifest. The **only** place the version number lives. |
| `worker/main.mjs` | Trusted worker: finds the repositories, runs `git` with fixed argument lists, keeps the status bar item. |
| `worker/icons.mjs` | Reads the file icon theme selected in Orca (read-only, from Orca's own settings: there is no host API) so the panel shows the same icons. |
| `worker/runner.mjs` | Where git runs: `spawn('git')` for local repositories, `ssh <alias> git …` for SSH workspaces. |
| `worker/*.test.mjs` | End-to-end tests against real temporary repositories (SSH path through a fake `ssh`). |
| `panel/index.html` | Sidebar panel (plain HTML/JS, no build step). |
| `panel/graph.js` | Graph lane layout and SVG renderer ported from VS Code (`scmHistory.ts`). |
| `panel/graph.test.mjs` | VS Code's layout tests, ported. |
| `editor/diff.html` | Read-only two-column diff for `.scmdiff` files the worker writes into `.git/scm-diff/`. |
| `docs/` | Plan and the VS Code reference the port follows. |

No build step and no dependencies. Keep it that way unless there is a real need.

## Develop

```sh
node --test worker/*.test.mjs panel/*.test.mjs   # needs git on PATH
orca plugin validate .              # must print no errors and no warnings
orca plugin dev load .              # rerun with the --approve <fingerprint> it prints
orca plugin dev request . scm.status
orca plugin shot local.source-control --panel scm
orca plugin logs local.source-control
```

## Rules that must not break

- **No command lines from the panel.** The panel sends an action name plus values. The worker allows only the actions in `ACTIONS` (looked up with `Object.hasOwn`) and only repositories found by the last scan, and checks every value before use: paths with `safeRelPath`, branch and tag names with `git check-ref-format`, existing refs with `git show-ref`, commits with a hex pattern plus `rev-parse --verify`, remotes against `git remote`, URLs with `checkUrl` (no leading `-`, no `ext::`/`fd::`). Locally git runs through `spawn('git', args)`, never a shell.
- **SSH: every argument is quoted on its own.** For a workspace on an SSH host the worker runs `ssh <alias> <command>`, where `<command>` is built only from fixed text plus POSIX single-quoted arguments (`shq`). Never splice panel input into the command unquoted, and never let it become the alias (the alias comes from `orca host list`).
- **Git never prompts or opens an editor** (`GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, ssh `BatchMode=yes`), so nothing hangs on input nobody can see.
- **No hard reset and no force push without a lease.** Reset is soft or mixed; force push is `--force-with-lease`. Destructive actions ask in the panel first. `window.confirm()` is ignored in Orca's sandboxed panel, so use the panel's own `confirm()` dialog.
- **No tracking, analytics or network calls** of our own. Only `git` (and `ssh` to reach an SSH workspace) talks to the network.
- **Panel ↔ worker answers stay under 1 MiB.** Page everything (graph 50 commits per page, status capped with a warning).
- **When VS Code has a bug or an odd spot:** fix it if the fix is simple; otherwise keep VS Code's behavior. The goal is to match VS Code, not to improve it.
- **No minified or obfuscated code.**
- **Keep access small.** Today: `workspace:read`, `workspace:write` (`editor.open`), `agent:read` (warn before committing while an agent works), `settings:own`. Adding a capability, panel, command or a higher `execution` makes every user approve the update again.
- **`engines.orca` must cover every host method we call.** `orca plugin validate` warns when it doesn't.

## Commits

- Conventional Commits: `fix(panel): …`, `feat(worker): …`.
- Agents: commit only when asked. Never push, tag or publish unless the user explicitly asks.
