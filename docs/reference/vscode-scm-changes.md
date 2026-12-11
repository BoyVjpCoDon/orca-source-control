# VS Code Source Control "Changes" view: reference and gap analysis for the Orca port

Scope: everything in VS Code's Source Control view above the Graph section (repository rows, title bar, commit input, action button, resource groups, rows, menus, behavior). Graph is covered in `vscode-scm-graph.md`. Source: VS Code `dd9b3dd` (Dec 2026). Comparison target: rekanara "Git Source Control" v0.1.0.

Path prefixes used in citations:

| Prefix | Path |
|---|---|
| `SVP` | `src/vs/workbench/contrib/scm/browser/scmViewPane.ts` (tree, renderers, sort, view actions, open/context menu) |
| `RR` | `src/vs/workbench/contrib/scm/browser/scmRepositoryRenderer.ts` (repository header row) |
| `IN` | `src/vs/workbench/contrib/scm/browser/scmInput.ts` (commit input widget) |
| `CON` | `src/vs/workbench/contrib/scm/browser/scm.contribution.ts` (views, `scm.*` settings, keybindings) |
| `MN` | `src/vs/workbench/contrib/scm/browser/menus.ts` |
| `CSS` | `src/vs/workbench/contrib/scm/browser/media/scm.css` |
| `PKG` | `extensions/git/package.json` (labels resolved via `package.nls.json`) |
| `SRC` | `extensions/git/src/sourceControl.ts` (groups, placeholder, count) |
| `REPO` | `extensions/git/src/repository.ts` (status parsing, letters, colors, diff URIs, validation) |
| `AB` / `PCC` | `extensions/git/src/actionButton.ts` / `postCommitCommands.ts` |
| `SB` | `extensions/git/src/statusbar.ts` (branch + sync items shown on the repo row) |
| `CMD` | `extensions/git/src/commands.ts` |
| `DG` / `DEC` / `GIT` | `extensions/git/src/diagnostics.ts` / `decorationProvider.ts` / `git.ts` |
| `RK-P` / `RK-W` / `RK-R` | rekanara `panel/index.html` / `worker/main.mjs` / `README.md` |

Menu ordering rule used below: groups sort `navigation` first, then by group name; inside a group by `@order` (missing = 0), then by title alphabetically (verified in `src/vs/platform/actions/common/menuService.ts:363-396`). Context menus show every non-`inline` item (`collectContextMenuActions`, `util.ts:117-119`); hover toolbars show only `inline` items (`SVP:569`, `SVP:758-765`).

---

## 1. Layout and structure

### 1.1 Views and top-level layout

| Item | VS Code behavior | Cite |
|---|---|---|
| Views in the container | "Repositories" (hidden by default), "Changes" (this doc), "Graph" | `CON:88-96`, `CON:104-110` |
| Row order inside one repository | notice → commit input → action button → resource groups | `SVP:2584-2611`, sorter `SVP:886-905` |
| Single repository (default) | no repository header row; repo children are top-level; git title actions move to the view title bar | `SVP:2577-2582`, `SVP:2379-2391` |
| Multiple repositories, or `scm.alwaysShowRepositories` | one collapsible header row per visible repo; input/button/groups nested under it | `SVP:2577-2578`, `CON:315-318` |
| Default expand state | repos, groups, folders expanded; files collapsed | `SVP:87-89` |
| Groups hidden entirely | when no group has resources AND an action button exists (multi-repo: when no changes) | `SVP:2607-2610` |
| Empty workspace / no repo | welcome content: "Initialize Repository", "Clone Repository", "Open Folder", parent-folder / unsafe / closed-repo prompts | `PKG:4285-4380` |

### 1.2 Repository header row (multi-repo)

Left to right: icon, name, description, status-bar actions, navigation actions, `...` overflow, count badge (`RR:91-104`, `RR:164-201`).

| Part | Content | Cite |
|---|---|---|
| Icon | `repo`; `repo-selected` when this repo is visible and >1 repos exist | `RR:114-125` |
| Name / description | `provider.name` (folder basename); description only to disambiguate same-name repos (shortened parent path); tooltip `Git: <full path>` | `RR:127-162` |
| Branch item (from `SB`) | `$(icon) <headLabel>`; click = `git.checkout` "Checkout Branch/Tag..."; disabled while checkout/commit/sync runs | `SB:48-62`, `SB:114` |
| `headLabel` | branch name or 8-char SHA, plus `*` (unstaged/untracked), `+` (staged), `!` (merge/rebase); "(Rebasing)" suffix | `REPO:3339-3352`, `SB:53-54` |
| Branch icon | `git-branch`, `git-branch-changes` (dirty), `git-branch-staged-changes`, `git-branch-conflicts` (merge/rebase), `lock` (protected), `tag`, `git-commit` (detached), `loading~spin` | `SB:65-98` |
| Sync item (from `SB`) | upstream: `$(sync)` + `"<behind>↓ <ahead>↑"` only when non-zero (read-only remote: only `↓`), click `git.sync`; no upstream: `$(cloud-upload)` "Publish Branch"; running: `$(sync~spin)` | `SB:240-285`, `REPO:3354-3371` |
| Sync tooltip | "Pull N commits from o/b" / "Push N commits to o/b" / "Pull N and push M commits between o/b" / "Synchronize Changes" | `REPO:3374-3394` |
| Navigation actions | `scm/title` group `navigation`: Commit (`$(check)`), Refresh (`$(refresh)`) | `PKG:1925-1934`, `RR:191-199` |
| `...` overflow | rest of `scm/title` (see 2.1) | `RR:195-199` |
| Count badge | `provider.count` (see 1.8); hidden by default (`scm.providerCountBadge: hidden`; `auto` hides 0) | `RR:183-187`, `CON:254-263`, `CSS:45` |
| Right-click on row | `scm/sourceControl`: Close Repository; Close Other Repositories (when >1); worktree items | `SVP:2219-2225`, `PKG:2085-2111` |

### 1.3 View title bar

| Mode | Visible icons | `...` menu | Cite |
|---|---|---|---|
| Single repo | Commit ✓, Refresh (git `navigation`); View as Tree/List toggle exists but `isHiddenByDefault` | View & Sort submenu, then git groups `1_header`, `2_main`, `3_footer` (2.1) | `PKG:1924-2004`, `SVP:1268-1315`, `SVP:1127-1133` |
| Multi repo | Collapse All Repositories ↔ Expand All Repositories (one at a time) | View & Sort only (git items need `scmProvider == git`, which is unset in multi-repo) | `SVP:1494-1539`, `SVP:2379-2391` |

View & Sort submenu (`SVP:1127-1140`, `SVP:1248-1456`):

| Group | Items |
|---|---|
| `0_repositories` (only >1 repo) | Repositories ▸ (per-repo visibility checkboxes, Sort by Discovery Time / Name / Path, Select Single / Multiple Repositories) |
| `1_viewmode` | View as List (toggled), View as Tree (toggled) |
| `2_sort` (list mode only) | Sort Changes by Name / by Path / by Status (toggled) |

Right-click on empty space in the view shows the same View & Sort menu (`SVP:2194-2203`).

### 1.4 Commit input box

| Aspect | VS Code | Cite |
|---|---|---|
| Widget | a Monaco editor (multi-line, word-wrap on, Enter = newline) | `IN:336-340` |
| Placeholder | `Message ({0} to commit on "<branch>")`, `{0}` = keybinding label of `scm.acceptInput` (Ctrl+Enter on Linux/Win, ⌘Enter on mac); no branch: `Message ({0} to commit)` | `SRC:272-280`, `IN:485-487` |
| Height | auto-grow from `scm.inputMinLineCount` (1) to `scm.inputMaxLineCount` (10) lines | `IN:695-708`, `CON:301-313` |
| Submit | Ctrl/Cmd+Enter → `acceptInputCommand` = `git.commit` | `CON:423-450`, `SRC:162` |
| Esc | clears validation message if shown, else clears the input | `CON:452-484` |
| Up/Down | at first/last position: previous/next commit message from history; Alt+Up/Down forces it | `CON:514-540` |
| Disabled | while a commit runs | `SRC:228-233` |
| Hidden | `git.showCommitInput: false` | `SRC:190-197` |
| Inline toolbar | `MenuId.SCMInputBox` (e.g. ✨ "Generate Commit Message", only when a provider has changes); `scm.showInputActionButton` | `IN:190-194`, `IN:853-866`, `IN:724-725` |
| Validation display | a popup under the input, only while it has focus; info/warning/error auto-hide after 5/8/10 s | `IN:355-360`, `IN:551-566`, `IN:759-800` |

Validation messages (all type Warning):

| Condition | Message | Default | Cite |
|---|---|---|---|
| status hit `git.statusLimit` | "Too many changes were detected. Only the first {0} changes will be shown below." | on | `REPO:1060-1065` |
| rebase in progress and text ≠ rebase commit message | "It's not possible to change the commit message in the middle of a rebase. ..." | on | `REPO:1067-1074` |
| `git.inputValidation` and only whitespace | "Current commit message only contains whitespace characters" | off | `DG:69-76` |
| `git.inputValidation` and line too long (subject `inputValidationSubjectLength` 50, body `inputValidationLength` 72) | "{n} character(s) over {limit} in current line" | off | `DG:79-96`, `PKG:3689-3703` |

### 1.5 Action button (below the input)

Selection order: enabled Commit → Publish Branch → Sync Changes → disabled Commit (`AB:104-125`). Hidden per kind with `git.showActionButton.{commit,publish,sync}` or globally `scm.showActionButton` (`PKG:3991`, `CON:352-355`).

| State | Label | Tooltip | Dropdown | Enabled when | Cite |
|---|---|---|---|---|---|
| Normal branch | `✓ Commit` (or the remembered post-commit primary, e.g. `↑ Commit & Push`) | `Commit Changes on "<branch>"` | yes (below) | has changes to commit (see note) and no commit running | `AB:127-180`, `PCC:121-127`, `PCC:178-208` |
| Detached / tag | `✓ Commit` | Commit Changes | none | same | `AB:168-176`, `AB:194-197` |
| Merge in progress | `✓ Continue` | Continue Merge | none | no unresolved conflicts | `AB:157-165`, `AB:139-143` |
| Rebase in progress | `✓ Continue` | Continue Rebase | none | no unresolved conflicts | `AB:148-155` |
| No upstream (named branch, not merging/rebasing) | `☁ Publish Branch` (spinner while running) | Publish Branch "<name>" | none | no checkout/sync running | `AB:209-234` |
| Upstream, ahead/behind ≠ 0 | `⟳ Sync Changes 2↓ 1↑` (short: `⟳ 2↓ 1↑`) | sync tooltip (1.2) | none | no checkout/sync running | `AB:236-260` |
| Nothing to do | `✓ Commit` disabled | | | | `AB:115` |

- "Has changes to commit" = staged changes, plus working-tree changes when smart commit is on or `git.suggestSmartCommit` (default true), so with defaults any change enables the button (`AB:297-321`).
- Commit dropdown groups: `[✓ Commit, ✓ Commit (Amend)]` then `[↑ Commit & Push, ⟳ Commit & Sync]`; choosing an entry also makes it the primary until the next commit (or permanently with `git.rememberPostCommitCommand`); `git.postCommitCommand` (`none`/`push`/`sync`) picks the default primary (`PCC:61-72`, `PCC:129-171`, `PCC:211-216`).
- Protected branch (`git.branchProtection`): icon becomes `lock` or `git-branch` and labels become "Commit to New Branch ..." (`PCC:30-58`, `PCC:183-203`).

### 1.6 Resource groups

Creation order = display order (sorter keeps groups at 0, `SVP:904-906`):

| # | id | Label | Shown when | Cite |
|---|---|---|---|---|
| 1 | `merge` | Merge Changes | non-empty (`hideWhenEmpty`) | `SRC:177`, `SRC:200` |
| 2 | `index` | Staged Changes | non-empty, unless `git.alwaysShowStagedChangesResourceGroup` | `SRC:178`, `SRC:182-188` |
| 3 | `workingTree` | Changes | always (no `hideWhenEmpty`), subject to the "no changes at all" rule in 1.1 | `SRC:179`, `SVP:862-870` |
| 4 | `untracked` | Untracked Changes | only with `git.untrackedChanges: separate`, non-empty | `SRC:180`, `SRC:201` |

Group header: label, hover toolbar, count badge = number of resources (`SVP:548-571`).

Status → group mapping (`git status -z -uall`, `GIT:2943-2958`; parse `REPO:3176-3218`):

| XY | Group | Letter | Tooltip text | Color token (dark / light) |
|---|---|---|---|---|
| `??` | Changes (`mixed`, default) / Untracked (`separate`) / dropped (`hidden`, uses `-uno`) | U | Untracked | `untrackedResourceForeground` #73C991 / #007100 |
| `DD AU UD UA DU AA UU` | Merge Changes | ! | Conflict: Both Deleted / Added By Us / ... / Both Modified | `conflictingResourceForeground` #e4676b / #ad0707 |
| X=`M` | Staged | M | Index Modified | `stageModifiedResourceForeground` #E2C08D / #895503 |
| X=`A` | Staged | A | Index Added | `addedResourceForeground` #81b88b / #587c0c |
| X=`D` | Staged | D | Index Deleted | `stageDeletedResourceForeground` #c74e39 / #ad0707 |
| X=`R` / `C` | Staged | R / C | Index Renamed / Copied | `renamedResourceForeground` #73C991 / #007100 |
| X=`T` | Staged | T | Type Changed | `modifiedResourceForeground` |
| Y=`M` | Changes | M | Modified | `modifiedResourceForeground` #E2C08D / #895503 |
| Y=`D` | Changes | D | Deleted | `deletedResourceForeground` #c74e39 / #ad0707 |
| Y=`A` (intent to add) / `R` / `T` | Changes | A / R / T | Intent to Add / Intent to Rename / Type Changed | added / renamed / modified |

Letters `REPO:59-92`, tooltips `REPO:94-117`, colors `REPO:119-150`, hex `PKG:4160-4260`.

### 1.7 File row

| Part | VS Code | Cite |
|---|---|---|
| File icon | from the file icon theme (resource label) | `SVP:775-782` |
| Name | file basename; NOT colored in this view (`colors: false`) | `SVP:781` |
| Folder path | dimmed relative folder as label description in list mode; hidden in tree mode | `SVP:678`, `SVP:708` |
| Status letter | right-aligned decoration badge, colored (1.6); comes from the file-decoration of the working-file URI, so a file in both Staged and Changes shows the same (working-tree) letter | `SVP:781`, `DEC:145-171` |
| Strikethrough | Deleted, Index Deleted, and conflict Both Deleted / Deleted By Us / Deleted By Them | `REPO:249-260` |
| Faded | always false for git | `REPO:263-269`, `CSS:284-286` |
| Tooltip | status text (1.6) | `SVP:675`, `REPO:245-247` |
| Rename | row shows the new path | `REPO:154-161` |

### 1.8 List vs tree, sort, counts

| Feature | VS Code | Cite |
|---|---|---|
| View mode | `scm.defaultViewMode` = `list`; per-workspace override stored in `scm.viewMode` | `CON:265-273`, `SVP:2267-2275` |
| Tree mode | folders first, then files, by name; compact single-child folders (`scm.compactFolders` true); folder rows get folder menus (2.3) | `SVP:940-952`, `CON:377-380` |
| List sort | `scm.defaultViewSortKey` = `path` (full path compare); `name` (basename); `status` (by tooltip text, then path) | `SVP:916-937`, `CON:275-284` |
| Group count | count badge on every group header | `SVP:564` |
| Repo count (`git.countBadge` all) | merge + staged + changes (+ untracked if `separate`); `tracked` excludes untracked; `off` = 0 | `SRC:244-269` |
| Activity-bar badge | `scm.countBadge` `all` (sum of repos) / `focused` / `off` | `CON:243-252`, `activity.ts:62-90` |
| Hover actions | shown on hover/focus; `scm.alwaysShowActions` forces always | `CSS:368-407`, `SVP:1790` |

---

## 2. Inline (hover) actions and context menus

### 2.1 Title / repository `...` menu (`scm/title`, `PKG:1924-2004`; identical `scm/repository` for the Repositories view, `PKG:2013-2084`)

| Group | Items (in order) |
|---|---|
| `navigation` (icons) | Commit, Refresh |
| `1_header` | Pull, Push, Clone, Checkout to..., Fetch |
| `2_main` | Commit ▸, Changes ▸, Pull, Push ▸, Branch ▸, Remote ▸, Stash ▸, Tags ▸, Worktrees ▸ |
| `3_footer` | Show Git Output |

Submenus (`PKG:2942-3242`; `NoVerify` items need `git.allowNoVerifyCommit`, `Force` items need `git.allowForcePush`, both default off):

| Submenu | Groups (separator between groups) |
|---|---|
| Commit | Commit, Commit Staged, Commit All, Undo Last Commit, Abort Rebase (enabled only in rebase) / [NoVerify ×3] / Commit (Amend), Commit Staged (Amend), Commit All (Amend) / [Amend NoVerify ×3] / Commit (Signed Off), Commit Staged (Signed Off), Commit All (Signed Off) / [Signed Off NoVerify ×3] |
| Changes | Stage All Changes, Unstage All Changes, Discard All Changes |
| Pull, Push | Sync, Sync (Rebase) (idle only) / Pull, Pull (Rebase), Pull from... / Push, [Push (Force)], Push to..., [Push to... (Force)] / Fetch, Fetch (Prune), Fetch From All Remotes |
| Branch | Merge..., Rebase Branch... / Create Branch..., Create Branch From... / Rename Branch..., Delete Branch..., Delete Remote Branch... / Publish Branch... |
| Remote | Add Remote..., Remove Remote |
| Stash | Stash, Stash (Include Untracked), Stash Staged (git ≥ 2.35) / Apply Latest Stash, Apply Stash... / Pop Latest Stash, Pop Stash... / Drop Stash..., Drop All Stashes... / View Stash... |
| Tags | Create Tag..., Delete Tag..., Delete Remote Tag... / Push Tags |
| Worktrees | Open Worktree in Current Window, Open Worktree in New Window / Create Worktree..., Delete Worktree |

### 2.2 Resource group header (`scm/resourceGroup/context`, `PKG:2267-2363`)

Inline order is `inline@1` then `inline@2` (alphabetical inside `@2`). Right-click shows the `1_modification` items plus "Collapse All" in tree mode (`SVP:1541-1564`).

| Group | Inline (hover) | Right-click | `when` notes |
|---|---|---|---|
| Merge Changes | `+` Stage All Merge Changes | Stage All Merge Changes | |
| Staged Changes | `diff-multiple` Open Staged Changes, `−` Unstage All Changes | Unstage All Changes | |
| Changes (`untrackedChanges: mixed`, default) | `diff-multiple` Open Changes, `discard` Discard All Changes, `+` Stage All Changes | Discard All Changes, Stage All Changes | |
| Changes (`separate` / `hidden`) | Open Changes, Discard All Tracked Changes, Stage All Tracked Changes | same two | `config.git.untrackedChanges != mixed` |
| Untracked Changes | Open Untracked Changes, Discard All Untracked Changes, Stage All Untracked Changes | Discard All Untracked Changes, Stage All Untracked Changes | |

"Open Changes" (`git.viewChanges`, `PKG:969-988`) opens one multi-file diff editor for the whole group.

### 2.3 Resource row (`scm/resourceState/context`, `PKG:2436-2667`) and tree folder (`scm/resourceFolder/context`, `PKG:2364-2435`)

Inline `@1` Open File needs `git.showInlineOpenFileAction` (default true) and shows "Open File" (`go-to-file`) when `git.openDiffOnClick` is true, else "Open Changes".

| Group | Inline (hover, in order) | Right-click (separator between groups) |
|---|---|---|
| Merge Changes | Open File, `+` Stage Changes | Open File / Stage Changes / Open Containing Folder, Reveal in Explorer View |
| Staged Changes | Open File, `−` Unstage Changes | Open Changes, Open File, Open File (HEAD) / Unstage Changes / Open Containing Folder, Reveal in Explorer View / Share ▸ |
| Changes | Open File, `discard` Discard Changes, `+` Stage Changes | Open Changes, Open File, Open File (HEAD) / Discard Changes, Stage Changes, Add to .gitignore / Open Containing Folder, Reveal in Explorer View / Share ▸ |
| Untracked Changes | Open File, Discard Changes (not in a fresh repo), Stage Changes | Open Changes, Open File, Open File (HEAD) / Discard Changes, Stage Changes, Add to .gitignore |
| Tree folder | Changes: Discard, Stage; Staged: Unstage; Merge: Stage | same + Add to .gitignore (Changes/Untracked) |

- "Open Containing Folder" only on local (`remoteName == ''`); "Compare with Workspace" (`worktree_diff`) only for worktree repos (`PKG:2528-2532`); Share ▸ is core (`MN:415-420`).
- `git.ignore` appends the exact file path(s) to `.gitignore`, no pattern picker (`CMD:4473-4495`).

---

## 3. Interaction behavior

### 3.1 Opening a file

Click runs the resource's default command: diff if `git.openDiffOnClick` (default true), else open the file (`REPO:457-469`). Single-click opens a preview editor, double-click pins it, middle-click opens the group's multi-file diff scrolled to the file (`SVP:2003-2031`).

| Resource | Opens | Left | Right | Title | Cite |
|---|---|---|---|---|---|
| Changes, Modified | diff | index version (`~`) | working file | `name (Working Tree)` | `REPO:547-548`, `REPO:579-592` |
| Staged, Modified / Renamed | diff | HEAD | index | `name (Index)` | `REPO:541-545`, `REPO:563-567` |
| Staged, Added | plain editor of index version | (none) | index | `name (Index)` | `REPO:478-493` |
| Untracked / Intent to add | plain editor of the working file | (none) | working file | `name (Untracked)` | `REPO:478-493` |
| Deleted (either group) | read-only HEAD version | (none) | HEAD | `name (Deleted)` | `REPO:569-571` |
| Conflict both modified/added | working file with markers; merge editor if `git.mergeEditor` (default false) | | | `name (Working Tree)` | `REPO:478-487` |
| Deleted by us / them | diff of stage 1 vs stage 3 / 2 | `~1` | `~3` / `~2` | `(Theirs)` / `(Ours)` | `REPO:550-577` |

### 3.2 Selection, keyboard, other

| Behavior | VS Code | Cite |
|---|---|---|
| Multi-select | standard tree: Ctrl/Cmd+click, Shift+click, Shift+arrows; can span groups | `SVP:1890-1922` |
| Action on selection | inline or context action on a selected row runs on every selected item of the same kind (resources vs groups), across groups; on an unselected row only that row | `SVP:608-627` |
| Keyboard | arrows move, Enter/Space open, type-to-navigate by file name, Ctrl/Cmd+Enter commits from the input | `SVP:1914`, `CON:423-428` |
| Focus prev/next input / group | commands exist without default keys | `CON:625-675` |
| Drag | rows can be dragged into editors | `SVP:341` |
| Auto reveal | `scm.autoReveal` (true) selects the active editor's file | `CON:286-290`, `SVP:2059-2060` |

### 3.3 Commit flow and prompts (`CMD:2408-2660`)

| Situation | VS Code | Cite |
|---|---|---|
| Unsaved files | `git.promptToSaveFilesBeforeCommit` (`always`): "Save All & Commit Changes" / "Commit Changes" | `CMD:2425-2455`, `PKG:3616` |
| Nothing staged, has changes | modal "There are no staged changes to commit. Would you like to stage all your changes and commit them directly?" Yes / Always (sets `enableSmartCommit`) / Never (clears `suggestSmartCommit`) | `CMD:2468-2493` |
| Smart commit scope | `git.smartCommitChanges` `all` / `tracked`; untracked excluded unless `untrackedChanges: mixed` | `CMD:2497-2499`, `CMD:2573-2579` |
| No changes at all | info "There are no changes to commit." + "Create Empty Commit" | `CMD:2518-2545` |
| Empty message | default `git.useEditorAsCommitInput: true` → git opens a `COMMIT_EDITMSG` editor tab; else an input box "Please provide a commit message" | `CMD:2510-2516`, `CMD:2617-2651` |
| Protected branch | modal "Commit to a New Branch" / "Commit Anyway" | `CMD:2587-2600` |
| After commit | runs the post-commit command (push/sync) from button choice, memento or `git.postCommitCommand` | `PCC:150-171` |

### 3.4 Discard and stage prompts

| Action | VS Code | Cite |
|---|---|---|
| Discard tracked file(s) | modal "Are you sure you want to discard changes in 'x'?" / "...ALL changes in N files? This is IRREVERSIBLE! ..." → "Discard File" / "Discard All N Files" | `CMD:2338-2352` |
| Discard mixed tracked + untracked | buttons "Discard All N Tracked Files" / "Discard All N Files" | `CMD:2302-2330` |
| Discard untracked | "Are you sure you want to DELETE ..."; default `git.discardUntrackedChangesToTrash: true` → "Move to Trash" (restorable) | `CMD:2370-2405`, `PKG:4148` |
| Stage file with conflict markers | "Are you sure you want to stage X with merge conflicts?" | `CMD:1570-1585`, `CMD:1695-1705` |

### 3.5 Relevant defaults

| Setting | Default | Effect | Cite |
|---|---|---|---|
| `git.untrackedChanges` | `mixed` | untracked inside Changes; `separate` → own group; `hidden` → `-uno` | `PKG:3913` |
| `git.statusLimit` | 10000 | cap on status entries; triggers warning + input validation | `PKG:4016`, `REPO:3072-3088`, `REPO:3125-3163` |
| `git.ignoreLimitWarning` | false | "too many active changes" notification, offers to `.gitignore` a known huge folder, "Don't Show Again" | `PKG:3509`, `REPO:3125-3163` |
| `scm.defaultViewMode` / `scm.defaultViewSortKey` | `list` / `path` | | `CON:265-284` |
| `scm.alwaysShowRepositories` | false | | `CON:315-318` |
| `scm.providerCountBadge` | `hidden` | repo-row badge | `CON:254-263` |
| `git.enableSmartCommit` / `git.suggestSmartCommit` / `git.smartCommitChanges` | false / true / `all` | | `PKG:3539-3563` |
| `git.postCommitCommand` / `git.rememberPostCommitCommand` | `none` / false | | `PKG:3632`, `PKG:3652` |
| `git.confirmEmptyCommits` | true | | `PKG:3571` |
| `git.openDiffOnClick` / `git.showInlineOpenFileAction` | true / true | | `PKG:3892`, `PKG:3679` |
| `git.alwaysShowStagedChangesResourceGroup` | false | | `PKG:3758` |
| `git.showActionButton` | commit/publish/sync all true | | `PKG:3991` |
| `git.inputValidation` (+ `Length` 72, `SubjectLength` 50) | false | | `PKG:3689-3703` |
| `git.countBadge` / `scm.countBadge` | `all` / `all` | | `PKG:3455`, `CON:243` |
| `git.useEditorAsCommitInput` | true | | `PKG:3528` |
| `git.allowForcePush` / `git.useForcePushWithLease` / `git.confirmForcePush` | false / true / true | | `PKG:3856-3875` |
| `git.autofetch` / `git.autofetchPeriod` | false / 180 s | | `PKG:3333-3353` |

---

## 4. Gap analysis vs rekanara

Legend: ✅ present, 🟡 partial / different, ❌ missing, ➕ rekanara extra (not in VS Code). Priority: P1 visible in every session, P2 common workflow, P3 niche.

### 4.1 Layout, header, title bar

| VS Code feature | Rekanara | Evidence | Prio |
|---|---|---|---|
| Single-repo mode without header row, git actions in the view title | 🟡 always renders a header row per repo, even with one repo | `RK-P:1142-1176`, `RK-P:1264-1267` | P1 |
| Repo name = basename, description only for duplicates | 🟡 shows path relative to the opened folder | `RK-P:1150`, `RK-P:305-309` | P3 |
| Branch label with `*` `+` `!` suffixes and state icons | 🟡 plain branch / short SHA + "(Merging)" etc.; one branch icon | `RK-P:1157-1159` | P2 |
| Sync item `⟳ 2↓ 1↑`, Publish `☁` when no upstream | ✅ (needs a remote; no-remote case shows nothing, VS Code shows Publish via publishers) | `RK-P:1161-1167` | P3 |
| Commit ✓ and Refresh icons, `...` overflow on the row | ✅ | `RK-P:1168-1172` | |
| Repo count badge hidden by default | 🟡 always shown when > 0 | `RK-P:1176` | P3 |
| Repo right-click: Close Repository / Close Other Repositories | ❌ | (no `contextmenu` on `summary`) | P3 |
| Title: Collapse ↔ Expand All Repositories | 🟡 only Collapse All, no Expand All | `RK-P:1249` | P3 |
| Title: View & Sort (list/tree, sort by name/path/status, repo visibility) | ❌ | `RK-P:1246-1251` | P2 |
| ➕ Clone, "Show Only Repositories With Changes", repo filter box, agent count | ➕ | `RK-P:1246-1268` | |
| Welcome: Initialize Repository / Clone when no repo | 🟡 text + Clone only, no `git init` | `RK-P:1260-1261` | P3 |

### 4.2 `...` menu

| VS Code feature | Rekanara | Evidence | Prio |
|---|---|---|---|
| `1_header` Pull, Push, Clone, Checkout to..., Fetch | ✅ | `RK-P:686-690` | |
| Commit ▸ base group + Abort Rebase | ✅ | `RK-P:694-700` | |
| Commit ▸ "Commit (Amend)" | ❌ (only Staged/All Amend) | `RK-P:701-702` | P3 |
| Commit ▸ Signed Off group, NoVerify groups (setting-gated) | ❌ | `RK-P:694-706` | P3 |
| ➕ Commit ▸ Commit & Push / Commit & Sync | ➕ (VS Code has them only in the button dropdown) | `RK-P:704-705` | |
| Changes ▸, Branch ▸, Remote ▸, Tags ▸ | ✅ | `RK-P:707-786` | |
| Pull, Push ▸ "Sync (Rebase)", "Push to... (Force)" | ❌ | `RK-P:712-726` | P3 |
| Push (Force) gated by `git.allowForcePush` | 🟡 always shown, uses `--force-with-lease` + confirm | `RK-P:721`, `RK-W:540` | P3 |
| Stash ▸ View Stash... | ❌ | `RK-P:749-762` | P3 |
| Worktrees ▸ | ❌ | | P3 |
| Show Git Output | ✅ (dialog listing commands) | `RK-P:659-676` | |
| ➕ Add Co-authors..., Show Commit History | ➕ | `RK-P:692`, `RK-P:788` | |

### 4.3 Commit input and action button

| VS Code feature | Rekanara | Evidence | Prio |
|---|---|---|---|
| Placeholder `Message (<key> to commit on "<branch>")` | 🟡 hard-codes `⌘Enter` on every OS (VS Code: Ctrl+Enter on Linux/Win) | `RK-P:1199` | P2 |
| Multi-line, auto-grow 1→10 lines | 🟡 textarea 30→200 px auto-grow | `RK-P:1198-1205` | P3 |
| Ctrl/Cmd+Enter commits | ✅ | `RK-P:1204` | |
| Esc clears input; Up/Down message history | ❌ (Esc only clears file selection) | `RK-P:1316-1318` | P3 |
| Validation: too-many-changes, rebase message, optional line length | ❌ | | P2 |
| ✨ generate message in the input | ✅ (agent based) | `RK-P:1217-1219` | |
| Action button switches Commit → Publish Branch → Sync Changes `N↓ M↑` → disabled Commit | ❌ always "Commit" (or "Commit Merge"), never disabled, never Publish/Sync | `RK-P:1206-1207` | P1 |
| Merge/Rebase button `✓ Continue` (disabled until conflicts resolved) | 🟡 "Commit Merge" for merge; rebase uses banner Continue/Abort | `RK-P:1181-1196`, `RK-P:1206` | P2 |
| Dropdown `[Commit, Commit (Amend)] / [Commit & Push, Commit & Sync]` | ✅ same items (+ Generate) but no separator between the two groups | `RK-P:1209-1216` | P3 |
| Chosen dropdown entry becomes the primary; `git.postCommitCommand` | ❌ primary is fixed | `RK-P:1206-1216` | P2 |
| Smart-commit modal Yes / Always / Never | 🟡 single "Stage All & Commit" confirm, no remembered choice | `RK-P:341-345` | P2 |
| "There are no changes to commit." + Create Empty Commit | 🟡 error only | `RK-P:342` | P3 |
| Empty message → `COMMIT_EDITMSG` editor / input box | 🟡 error "Write a commit message first." | `RK-P:335-338` | P3 |
| ➕ warn before committing while an agent is working | ➕ | `RK-P:339` | |

### 4.4 Groups and rows

| VS Code feature | Rekanara | Evidence | Prio |
|---|---|---|---|
| Group order Merge → Staged → Changes (→ Untracked) | ✅ | `RK-P:1222-1226` | |
| `git.untrackedChanges` separate / hidden | ❌ always mixed, `--untracked-files=all` | `RK-W:86`, `RK-W:271` | P2 |
| Changes sorted by path (untracked interleaved) | 🟡 porcelain-v2 order: tracked entries first, untracked appended at the end | `RK-W:84-99` | P1 |
| Sort by name / status, tree view + compact folders, folder actions | ❌ | `RK-P:980-1027` | P2 |
| Group header label + count badge + hover actions | ✅ | `RK-P:962` | |
| Staged inline: Open Staged Changes (multi-diff), Unstage All | 🟡 Unstage All only | `RK-P:954-955` | P3 |
| Changes inline: Open Changes, Discard All, Stage All | 🟡 Discard All, Stage All (no multi-diff) | `RK-P:956-960` | P3 |
| Merge inline: Stage All Merge Changes | ✅ + ➕ Accept All Current / Incoming | `RK-P:948-953` | |
| Group right-click menu (Stage/Discard/Unstage All, Collapse All) | ❌ | `RK-P:962` | P3 |
| Row: file-type icon | ❌ | `RK-P:981-983` | P2 |
| Row: name + dimmed folder path | ✅ | `RK-P:981-983`, `RK-P:129-130` | |
| Row: name not colored, colored status letter | ✅ | `RK-P:131-132` | |
| Letter colors match `gitDecoration.*` (U/R green #73C991, A #81b88b, M #E2C08D, D #c74e39, ! #e4676b) | 🟡 own palette; U uses "added" green, R/C use accent blue | `RK-P:17-18`, `RK-P:132` | P3 |
| Strikethrough for deleted incl. conflict deleted-by-us/them | 🟡 only status `D` (conflicts are all `!`) | `RK-P:133`, `RK-P:1020`, `RK-W:94-96` | P3 |
| Tooltip with status text ("Index Modified", "Conflict: Both Modified") | 🟡 generic labels; conflict kind (UU/AA/DU...) is not parsed | `RK-P:1018`, `RK-W:94-96` | P3 |
| Inline: Open File, Discard, Stage / Open File, Unstage | ✅ (+ ➕ inline Add to .gitignore for untracked) | `RK-P:993-1017` | |
| Row right-click: Open Changes, Open File, Open File (HEAD) / Stage or Unstage, Discard, Add to .gitignore / Open Containing Folder, Reveal in Explorer View | 🟡 has Open File, Open/Hide Changes, Add to .gitignore; missing Stage/Unstage/Discard, Open File (HEAD), Reveal | `RK-P:811-823` | P2 |
| ➕ File History, Blame, Copy Relative Path, `.gitignore` pattern picker | ➕ | `RK-P:800-823` | |

### 4.5 Interaction

| VS Code feature | Rekanara | Evidence | Prio |
|---|---|---|---|
| Click opens a side-by-side diff editor (preview), double-click pins, middle-click multi-diff | 🟡 click toggles an inline unified diff under the row | `RK-P:883-894`, `RK-P:987-991` | P1 |
| Diff sides: Changes = index↔working; Staged = HEAD↔index | ✅ same semantics (`git diff` / `--cached`) | `RK-W:645-654` | |
| Untracked / added open as a plain file, deleted as HEAD version | 🟡 untracked shown as diff vs `/dev/null`; deleted shown as removal diff | `RK-W:648-650` | P3 |
| `git.openDiffOnClick: false` → open file | ❌ | | P3 |
| Multi-select across groups; actions apply to same-kind selection | 🟡 Ctrl/Shift+click works only inside one group | `RK-P:964-979` | P3 |
| Arrow-key navigation, type-to-navigate, Enter opens | 🟡 Tab + Enter only, no arrows | `RK-P:992` | P3 |
| ➕ per-hunk Stage / Unstage / Discard inside the inline diff | ➕ (VS Code does this in the diff editor gutter) | `RK-P:909-931`, `RK-W:496-505` | |
| Discard confirm: modal, "IRREVERSIBLE", "Discard File" / "Discard All N Files" | ✅ similar wording | `RK-P:1004-1014`, `RK-P:958` | |
| Untracked discard goes to Trash by default | ❌ `git clean -f` deletes permanently | `RK-W:478`, `RK-W:521` | P2 |
| Warn before staging a file that still has conflict markers | ❌ "Stage (mark resolved)" stages directly | `RK-P:1016`, `RK-P:953` | P2 |
| `git.statusLimit` (10000) cap + "too many changes" warning | ❌ no limit; note `git()` silently truncates stdout at 400 000 chars, which can cut `git status` output mid-record | `RK-W:27`, `RK-W:50`, `RK-W:271` | P2 |
| Activity-bar count badge | 🟡 status-bar item with branch / change count instead | `RK-W:319-351` | P3 |
| Auto-reveal the active editor's file | ❌ | | P3 |

### 4.6 Suggested order of work

1. P1: action-button state machine (Commit / Publish / Sync / Continue, disabled state) and the dropdown "becomes primary" behavior.
2. P1: single-repo layout without a header row (title-bar actions instead), keep the per-repo rows for 2+ repos.
3. P1: sort Changes by path with untracked interleaved; then add View & Sort (list/tree, name/path/status).
4. P1: decide on diff opening: keep the inline diff (it carries per-hunk staging) but consider an "Open Changes" side-by-side option if Orca exposes a diff editor.
5. P2: row context menu parity (Stage/Unstage/Discard, Open File (HEAD)), conflict-marker check on stage, Trash for untracked discard, status-limit handling, OS-correct keybinding label, input validation messages, `untrackedChanges` setting, file-type icons.
