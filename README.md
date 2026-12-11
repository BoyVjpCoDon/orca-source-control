# VS Code-style Source Control for Orca

An Orca sidebar panel that follows VS Code's Source Control view: the commit box and Staged/Changes on top, the commit Graph below. It works for local folders and for workspaces on SSH hosts (git runs over `ssh <alias>` from the Orca desktop app).

Fork of [rekanara/git-source-control-orca-plugin](https://github.com/rekanara/git-source-control-orca-plugin); the graph is ported from VS Code. See `NOTICE` for credits and `docs/plan.md` for the plan.

## Develop

```sh
node --test worker/*.test.mjs panel/*.test.mjs
orca plugin validate .
orca plugin dev load .
```

Shortcut: `Mod+Alt+G` opens the panel. Settings: repository scan depth, auto fetch, the agent that writes commit messages.
