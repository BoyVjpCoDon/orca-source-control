# VS Code-style Source Control for Orca

An Orca sidebar panel that follows VS Code's Source Control view: the commit box and Staged/Changes on top, the commit Graph below. It works for local folders and for workspaces on SSH hosts (git runs over `ssh <alias>` from the Orca desktop app).

Fork of [rekanara/git-source-control-orca-plugin](https://github.com/rekanara/git-source-control-orca-plugin); the graph is ported from VS Code. See `NOTICE` for credits and `docs/plan.md` for the plan.

## Develop

```sh
node --test worker/*.test.mjs panel/*.test.mjs
orca plugin validate .
orca plugin dev load .
```

Shortcut: `Mod+Alt+G` opens the panel. Settings: repository scan depth, auto fetch.

## Permissions & Data Access

This plugin runs as a `trusted-worker` so it can run `git` locally or over `ssh`. In addition to standard workspace Git operations, it performs the following actions:

- **Orca icon theme state (read-only):** Because Orca does not yet expose a Host API for the active file icon theme, the worker reads `orca-profile-index.json`, queries `profiles/<id>/profile-state.db` read-only via `sqlite3`, and reads `.svg` files from the active icon-theme plugin under Orca's user data directory (`<userData>/plugins/<pluginKey>/`). This relies on Orca's internal storage layout and may stop showing file/folder icons if Orca changes its schema before a Host API is added.
- **Orca CLI calls:** Invokes `orca host list`, `orca worktree list`, `orca plugin list`, `orca plugin open`, and `orca file diff` to resolve SSH/environment workspaces, open the panel with `Mod+Alt+G`, and open Orca's native diff editor for Changes/Staged files.
- **Temporary diff files:** Writes `.scmdiff` files under `<gitdir>/scm-diff/` (or `<workspace>/.scm-diff/` with a `.gitignore` containing `*` when the Git directory sits outside the workspace, such as linked worktrees) to open two-column diff tabs.
- **Persistent SSH connections:** For workspaces on SSH hosts, passes `-o ControlMaster=auto -o ControlPersist=1800` so `git` commands reuse an authenticated SSH connection for up to 30 minutes of inactivity, with control sockets stored inside a user-private `0700` directory (`$XDG_RUNTIME_DIR/orca-scm`, `~/.ssh/orca-scm`, or a `0700` per-user directory in temp).
