# Git Source Control & Graph for Orca

VS Code's Source Control view in Orca's sidebar: the commit box and your changes on top, the commit graph below. It stays next to your work instead of taking up an editor tab, and works for local folders and for workspaces on SSH hosts.

![The Source Control panel in Orca](assets/store/cover.png)

## Install

1. In Orca, open **Settings → Plugins** and search for **Source Control** by `boyvjpcodon`.
2. Install it and approve the access it asks for (see [Permissions & Data Access](#permissions--data-access)).
3. Press `Mod+Alt+G`, or open **Source Control** in the right sidebar.

If it is not listed, add the community marketplace first: **Settings → Plugins → Add marketplace**, URL `https://github.com/stablyai/orca-community-plugins.git`, ref `main`.

Requires Orca 1.4.291 or later and `git` on your PATH. For SSH workspaces, `git` must be on the host, and `ssh` must connect without asking for a password.

## Features

### Changes

- Stage, unstage or discard files, shown as a list or a tree. For single hunks, right-click a file and choose **Show Inline Diff**.
- Commit, amend, or commit and push or sync in one step.
- See the files your branch has already committed compared with its base.
- Settle merge conflicts by accepting the current or incoming version of a file, then continue or abort the merge or rebase.
- Get a warning before you commit while an agent is still working in the workspace.

### Graph

![The commit graph](assets/store/graph.png)

- See branches, tags, and incoming and outgoing commits in the same lanes as VS Code.
- Open a commit to see its files, and click a file for its diff.
- Right-click a commit to check out, branch, tag, cherry-pick or compare it.

### Repositories and SSH

![A workspace on an SSH host](assets/store/ssh.png)

- Work with several repositories in one folder, each with its own branch and commit box.
- On SSH workspaces, `git` runs on the host through your own `ssh`. There is nothing to install there besides `git`.
- Branches, remotes, stashes, tags, file history and blame are in the menus.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Repository scan depth | 3 | How many folder levels below the opened folder to look for repositories (0-8) |
| Auto fetch (minutes) | 0 (off) | How often to fetch while the panel is open, so incoming commits show up |

## Permissions & Data Access

This plugin runs as a `trusted-worker` so it can run `git` locally or over `ssh`, using the logins you already have.

- **Private:** no tracking, no analytics and no network requests of its own; only `git` and `ssh` connect out. It never asks for or stores passwords or keys.
- **Safe by default:** discarding changes, resetting and force pushing ask first. There is no hard reset, and force push always uses `--force-with-lease`.

| Capability | Used for |
| --- | --- |
| `workspace:read` | Finding the Git repositories in the open workspace |
| `workspace:write` | Opening files and diffs in Orca's editor |
| `agent:read` | Refreshing when an agent stops, and warning before you commit while one is working |
| `settings:own` | Reading scan depth and auto fetch |

In addition to standard workspace Git operations, it performs the following actions:

- **Orca icon theme state (read-only):** Because Orca does not yet expose a Host API for the active file icon theme, the worker reads `orca-profile-index.json`, queries `profiles/<id>/profile-state.db` read-only via `sqlite3`, and reads `.svg` files from the active icon-theme plugin under Orca's user data directory (`<userData>/plugins/<pluginKey>/`). This relies on Orca's internal storage layout and may stop showing file/folder icons if Orca changes its schema before a Host API is added.
- **Orca CLI calls:** Invokes `orca host list`, `orca worktree list`, `orca plugin list`, `orca plugin open`, and `orca file diff` to resolve SSH/environment workspaces, open the panel with `Mod+Alt+G`, and open Orca's native diff editor for Changes/Staged files.
- **Temporary diff files:** Writes `.scmdiff` files under `<gitdir>/scm-diff/` (or `<workspace>/.scm-diff/` with a `.gitignore` containing `*` when the Git directory sits outside the workspace, such as linked worktrees) to open two-column diff tabs.
- **Persistent SSH connections:** For workspaces on SSH hosts, passes `-o ControlMaster=auto -o ControlPersist=1800` so `git` commands reuse an authenticated SSH connection for up to 30 minutes of inactivity, with control sockets stored inside a user-private `0700` directory (`$XDG_RUNTIME_DIR/orca-scm`, `~/.ssh/orca-scm`, or a `0700` per-user directory in temp).

## Develop

```sh
node --test worker/*.test.mjs panel/*.test.mjs
orca plugin validate .
orca plugin dev load .
```

There is no build step and there are no dependencies. See `docs/plan.md` for the plan.

## Credits

Fork of [rekanara/git-source-control-orca-plugin](https://github.com/rekanara/git-source-control-orca-plugin); the graph is ported from VS Code. See `NOTICE` for credits. MIT licensed.
