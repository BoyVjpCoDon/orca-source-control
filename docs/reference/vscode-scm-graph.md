# VS Code Source Control Graph: reference for the Orca port

Source: VS Code `dd9b3dd` (Dec 2026, MIT, "Copyright (c) Microsoft Corporation"). This doc uses these path prefixes:

| Prefix | Path |
|---|---|
| `H` | `src/vs/workbench/contrib/scm/browser/scmHistory.ts` (layout + SVG) |
| `VP` | `src/vs/workbench/contrib/scm/browser/scmHistoryViewPane.ts` (view, tree, actions) |
| `CSS` | `src/vs/workbench/contrib/scm/browser/media/scm.css` |
| `HC` | `src/vs/workbench/contrib/scm/common/history.ts` (types) |
| `CON` | `src/vs/workbench/contrib/scm/browser/scm.contribution.ts` (view registration, settings) |
| `CHAT` | `src/vs/workbench/contrib/scm/browser/scmHistoryChatContext.ts` |
| `T` | `src/vs/workbench/contrib/scm/test/browser/scmHistory.test.ts` (11 layout tests, good port fixtures) |
| `HP` | `extensions/git/src/historyProvider.ts` |
| `GIT` | `extensions/git/src/git.ts` |
| `REPO` | `extensions/git/src/repository.ts` |
| `HOV` | `extensions/git/src/hover.ts` |
| `PKG` / `NLS` | `extensions/git/package.json` / `package.nls.json` |

The view is registered as "Graph" (`workbench.scm.history`), weight 40, order 2, only visible when `scm.historyProviderCount != 0` (CON:129-144). The empty-state text is "The selected source control provider does not have any source control history items." (CON:84-85).

---

## 1. Data

### 1.1 The `git log` call

`provideHistoryItems` (HP:251-338) → `Repository.log` (GIT:1540-1610). The final command for a graph page:

```
git -c i18n.logOutputEncoding=UTF-8 log --format=%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B -z \
    --shortstat [--diff-merges=first-parent  (git >= 2.31)] \
    -n<pageSize> [--skip=<loadedCount>] \
    --topo-order --decorate=full --stdin        # stdin = one revision SHA per line
```

| Piece | Value | Cite |
|---|---|---|
| Format | `%H %aN %aE %at %ct %P %D %B` separated by `\n`, records separated by NUL (`-z`) | GIT:399, 1546 |
| Parse regex | hash, author, email, author ts, commit ts, parents (space-split), refs (`,`-split, trimmed), message, optional shortstat line after NUL | GIT:969-1012 |
| Ordering | `--topo-order` (only added when `refNames` is passed, which the graph always does) | GIT:1588-1590 |
| Decoration | `--decorate=full`, so `%D` is e.g. `HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1` | GIT:1590 |
| Start points | the `revision` (SHA) of each ref in the filter, de-duplicated, sent through `--stdin` to avoid argv limits with the "All" filter | VP:1502, HP:257, GIT:1592-1596 |
| Stats | `--shortstat` plus `--diff-merges=first-parent`, so merge stats are vs first parent | GIT:1548-1554 |
| Empty repo | non-zero exit → `[]`; also `[]` if there is no current ref (no HEAD) | GIT:1603-1607, HP:252-254 |
| Not used by the view | `filterText` (`--author`/`--grep` search) exists in the API but the Graph view never passes it | HP:276-278, 557-577 |

Each commit becomes an `ISCMHistoryItem` (HC:63-76, HP:317-330): `id`=hash, `parentIds`, `subject` (first line), `message` (emojified, with issue links), `author`, `authorEmail`, `authorIcon` (avatar URL or `$(account)`), `displayId` = hash truncated to `git.commitShortHashLength` (default 7, HP:85-92), `timestamp` (author date), `statistics`, `references`, `tooltip`.

Refs parsed from `%D` (HP:492-541):

| `%D` token | ref `id` | `name` | category | icon |
|---|---|---|---|---|
| `refs/remotes/origin/HEAD` | skipped | | | |
| `HEAD -> refs/heads/X` | `refs/heads/X` | `X` | branches | `target` |
| `refs/heads/X` | `refs/heads/X` | `X` | branches | `git-branch` |
| `refs/remotes/R/X` | same | `R/X` | remote branches | `cloud` |
| `tag: refs/tags/X` | `refs/tags/X` | `X` | tags | `tag` |

Sorted heads → remotes → tags, then `localeCompare` by name (HP:21-42). Icons: `extensions/git/src/icons.ts:15-25`.

### 1.2 Paging and "Load More"

| Item | Behaviour | Cite |
|---|---|---|
| Page size | `scm.graph.pageSize`, default 50, clamped 1..1000 | CON:393-399, VP:1501 |
| First load | `skip=0`, `limit=pageSize` | VP:1504-1509 |
| Load more | re-uses the cached filter refs and merge base, fetches `skip = number of real commits already loaded`, appends, then **recomputes the whole layout** over all loaded commits (synthetic incoming/outgoing rows are stripped first) | VP:1489-1544 |
| Load to a commit | `loadMore(cursor)` loops pages until the commit id is loaded (used by "Go to Current History Item") | VP:1463-1475, 1509, 2236 |
| When the row appears | after the last commit if its `outputSwimlanes.length > 0`, i.e. some lane still continues down. There is no `limit+1` probe | VP:1098-1107 |
| Auto paging | `scm.graph.pageOnScroll` (default true): rendering the Load More row triggers the load and shows a shimmer placeholder; if false the row reads `$(fold-down) Load More...` (`$(loading~spin)` while loading) and loads on click | CON:388-392, VP:905-924, 2344-2349 |
| Load-more row graph | vertical lines only, one per open lane (`renderSCMHistoryGraphPlaceholder`) | VP:906-908, H:278-291 |
| Refresh | drops state, reloads page 1, scrolls to top, clears "Outdated" | VP:2158-2177 |

Refresh triggers (VP:2018-2099):

| Trigger | Reaction |
|---|---|
| Current ref id changes (checkout) | refresh |
| Ref add/remove/modify, user action | refresh |
| Ref change from a silent op (auto-fetch, `HP:215`) | refresh only if scrolled to top; else show an "Outdated" badge in the header with hover "Please refresh the graph using the refresh action ($(refresh))." (VP:1927-1954) |
| Filter change, repository change, `scm.graph.showIncomingChanges` / `showOutgoingChanges` change | refresh |

### 1.3 Which refs are drawn (the ref picker)

The provider exposes three "current" refs (HP:94-225):

| Ref | How it is resolved | Default color token |
|---|---|---|
| `historyItemRef` (current) | `refs/heads/<HEAD>`; detached → the SHA; on a tag → `refs/tags/<tag>`; icon `target` | `scmGraph.historyItemRefColor` = `charts.blue` |
| `historyItemRemoteRef` (upstream) | `refs/remotes/<remote>/<branch>` from HEAD's upstream (or `refs/heads/...` if `remote = .`); none if detached / tag / no upstream | `scmGraph.historyItemRemoteRefColor` = `charts.purple` |
| `historyItemBaseRef` (base) | `REPO.getBranchBase` (REPO:1717-1760): git config `branch.<b>.vscode-merge-base` → reflog "Created from" → default branch of the default remote; only remote branches; dropped when it equals the upstream; recomputed only when the branch name changes | `scmGraph.historyItemBaseRefColor` = `#EA5C00` |

The ref objects get their `color` in `src/vs/workbench/api/browser/mainThreadSCM.ts:266-268` (current → `historyItemRefColor`, upstream → `historyItemRemoteRefColor`, base → `historyItemBaseRefColor`), declared at H:30-32 (`charts.blue`, `charts.purple`, `#EA5C00`). Verified.

Filter modes (VP:1627-1668), persisted per repo in workspace storage `scm.graphView.referencesFilter` (VP:1670-1684):

| Mode | Picker label / tooltip | Refs passed to `git log` |
|---|---|---|
| `auto` (default) | "Auto" / "current, remote, base" names | current + remote + base (whichever exist) |
| `all` | "All" / "All history item references" | every ref from `for-each-ref`: branches, then remote branches, then tags (HP:227-249) |
| list of ref ids | single ref name, or "{n} Items" | those refs, re-resolved to their latest SHA; if none survive, resets to `auto` |

Picker UI (VP:1728-1859): multi-select quick pick, placeholder "Select one/more history item references to view, type to filter"; first "All", "Auto", then (if a custom filter is active) the currently selected refs, then separators per category (`branches`, `remote branches`, `tags`), each item showing the icon, name and description (`<shortSha>`, "Remote branch at <sha>", "Tag at <sha>", HP:579-609). Selecting All/Auto clears the other selections and vice versa.

### 1.4 Incoming / Outgoing synthetic rows

Merge base = `git merge-base <currentRef.name> <remoteRef.name>`, computed once per state (VP:1512-1516, HP:453-486, GIT:2085-2102). Rows are added after the layout by `addIncomingOutgoingChangesHistoryItems` (H:421-531).

| | Incoming Changes | Outgoing Changes |
|---|---|---|
| Setting (default true) | `scm.graph.showIncomingChanges` | `scm.graph.showOutgoingChanges` (CON:410-419) |
| Extra condition | remote ref is in the filter, `current.revision != remote.revision`, merge base known, `remote.revision != mergeBase` (= behind) | current ref in the filter, same revision/merge-base check, `current.revision != mergeBase` (= ahead) |
| Position | inserted just above the merge-base row; the row above it that has the remote-colored lane going to the merge base is rewired to point at the incoming node; skipped if that row is a 2-parent commit that already contains the merge base ("already merged", issue #276064) | inserted just above the HEAD row, on a new lane at the right end; HEAD's input lanes get `{id: HEAD, color: refColor}` appended so the node connects down to HEAD |
| Item fields | id `scm-graph-incoming-changes`, `displayId` = zeros, subject "Incoming Changes", author = remote ref name, parent = merge base | id `scm-graph-outgoing-changes`, subject "Outgoing Changes", author = current ref name, parent = HEAD |
| Needs loaded rows | merge-base row and its predecessor must be loaded | HEAD row must be loaded |

Neither row has a context menu (VP:2357-2361) or a hover (tooltip is undefined, so the hover content is the empty message, H:564-566). Both keep the inline "Open Changes" action.

### 1.5 Working tree

The working tree / uncommitted changes are **never** a row in the Graph view. The only synthetic rows are Incoming/Outgoing (branch vs upstream), and those compare commits, not the working tree. Uncommitted changes live in the Changes view above.

---

## 2. Lane layout algorithm

### 2.1 Model

```ts
interface GraphNode { id: string; color: ColorId }          // HC:78-81 (a lane = "expected next commit id" + color)
interface HistoryItemViewModel {                           // HC:83-88
  historyItem: HistoryItem;
  inputSwimlanes: GraphNode[];   // lanes entering the row from above (= previous row's output)
  outputSwimlanes: GraphNode[];  // lanes leaving the row downwards
  kind: 'HEAD' | 'node' | 'incoming-changes' | 'outgoing-changes';
}
```

Properties that differ from "Git Graph"-style layouts: lanes are a **dense array** (no empty slots); when a lane ends, every lane to its right shifts left on the next row (drawn as an S-curve); new lanes are **always appended on the right**; a merge parent always gets a **new** lane even if another lane already waits for that commit; lanes that wait for the same commit converge into its node.

### 2.2 Colors

| Token | Default | Use | Cite |
|---|---|---|---|
| `scmGraph.foreground1..5` | `#FFB000`, `#DC267F`, `#994F00`, `#40B0A6`, `#B66DFF` | rotating lane palette (5 colors) | H:46-52 |
| `scmGraph.historyItemRefColor` | `charts.blue` | current branch lane + badge, outgoing node | H:30 |
| `scmGraph.historyItemRemoteRefColor` | `charts.purple` | upstream lane + badge, incoming node | H:31 |
| `scmGraph.historyItemBaseRefColor` | `#EA5C00` | base branch lane + badge | H:32 |
| `scmGraph.historyItemHoverLabelForeground` | `panel.background` | text on colored badges | H:39 |
| `scmGraph.historyItemHoverDefaultLabelForeground` / `...Background` | `foreground` / `badge.background` | uncolored badges | H:37-38 |
| `scmGraph.historyItemHoverAdditionsForeground` | light `#587C0C`, dark `#81B88B` | hover "+" stats | H:40 |
| `scmGraph.historyItemHoverDeletionsForeground` | light `#AD0707`, dark `#C74E39` | hover "-" stats | H:41 |

Color map built per load (VP:1594-1625): `currentRef.id → its color`, and (only if a current ref exists) `remoteRef.id → color`, `baseRef.id → color`; every other ref **in the filter** maps to `undefined` ("take the lane color"). Refs not in the filter are absent from the map.

`getLabelColor(item)` (H:54-69): incoming → remote color, outgoing → ref color, else the first ref of the item (in provider order) whose map entry is a defined color, else `undefined`.

### 2.3 Step by step (`toISCMHistoryItemViewModelArray`, H:293-408)

```ts
// Port of H:293-391 (MIT). colorMap: refId -> ColorId | undefined. PALETTE = scmGraph.foreground1..5
let colorIndex = -1;
const vms: HistoryItemViewModel[] = [];
for (const item of items) {                                       // items in `git log --topo-order` order
  const kind = item.id === currentRef?.revision ? 'HEAD' : 'node';
  const input = (vms.at(-1)?.outputSwimlanes ?? []).map(n => ({ ...n }));
  const output: GraphNode[] = [];
  let firstParentAdded = false;

  // (1) Copy lanes; the FIRST lane waiting for this commit becomes its first parent; other lanes
  //     waiting for it are dropped (they converge into the node). NOTE: whole block is skipped for a
  //     root commit (no parents) -> output stays [] and all pass-through lanes end there (quirk).
  if (item.parentIds.length > 0) {
    for (const node of input) {
      if (node.id === item.id) {
        if (!firstParentAdded) {
          output.push({ id: item.parentIds[0], color: getLabelColor(item, colorMap) ?? node.color });
          firstParentAdded = true;
        }
        continue;
      }
      output.push({ ...node });
    }
  }

  // (2) Remaining parents (or ALL parents if the commit was not expected = new branch tip) are
  //     appended at the right end. Color: label color of the commit (i==0) or of the parent commit
  //     if it is in the loaded list (i>0), else the next palette color.
  for (let i = firstParentAdded ? 1 : 0; i < item.parentIds.length; i++) {
    let color = i === 0
      ? getLabelColor(item, colorMap)
      : (p => p ? getLabelColor(p, colorMap) : undefined)(items.find(h => h.id === item.parentIds[i]));
    if (!color) { colorIndex = (colorIndex + 1) % PALETTE.length; color = PALETTE[colorIndex]; }
    output.push({ id: item.parentIds[i], color });
  }

  // (3) Ref colors: map value if defined; if the ref is in the map with `undefined`, use the node
  //     color (rule in 2.4); if not in the map, stays undefined (grey badge). Then sort refs:
  //     current(1) < remote(2) < base(3) < any colored(4) < rest(99), stable (H:533-559).
  vms.push({ historyItem: { ...item, references: colorAndSortRefs(item) }, kind, inputSwimlanes: input, outputSwimlanes: output });
}
addIncomingOutgoingChangesHistoryItems(vms, currentRef, remoteRef, addIncoming, addOutgoing, mergeBase); // H:421-531
```

### 2.4 Node position and color (H:133-141, 410-419)

- `circleIndex` = index of the first input lane whose id is this commit; if none (new tip), `input.length` (a new column on the right).
- `circleColor` = `output[circleIndex].color` if it exists, else `input[circleIndex].color`, else `historyItemRefColor`. Since the first parent replaces the commit's lane in place, the node normally takes the color of the lane continuing below it, which is the ref color when the commit carries the current/remote/base ref. Lane color therefore flows down the first-parent chain and switches when a commit with a colored ref is reached (see T:518-604).

### 2.5 Worked example (T:115-176, `a→b`, `b` = merge of `c`,`d`, `d→c`, `c→e`)

| Row | input | output | node column |
|---|---|---|---|
| a | `[]` | `[b:c0]` | 0 (new tip, palette 0) |
| b (merge) | `[b:c0]` | `[c:c0, d:c1]` | 0; second parent gets a new lane, palette 1 |
| d | `[c:c0, d:c1]` | `[c:c0, c:c1]` | 1; two lanes now wait for `c` |
| c | `[c:c0, c:c1]` | `[e:c0]` | 0; lane 1 converges into the node |
| e | `[e:c0]` | `[f:c0]` | 0 |

---

## 3. Rendering

### 3.1 Constants

| Constant | Value | Cite |
|---|---|---|
| `SWIMLANE_HEIGHT` (row height) | 22 px (also list row height) | H:21, VP:485-487 |
| `SWIMLANE_WIDTH` (lane pitch) | 11 px; lane `i` is at `x = 11*(i+1)`; node center `y = 11` | H:22, 83-84 |
| `SWIMLANE_CURVE_RADIUS` | 5 | H:23 |
| `CIRCLE_RADIUS` / `CIRCLE_STROKE_WIDTH` | 4 / 2 | H:24-25 |
| SVG width | `11 * (max(input.length, output.length, 1) + 1)`; height 22 | H:271-273 |
| Line style | `fill:none; stroke-width:1px; stroke-linecap:round; stroke: var(--vscode-<color>)` | H:71-79 |

### 3.2 SVG paths per row (`renderSCMHistoryItemGraph`, H:125-276)

Let `X(i) = 11*(i+1)`, `c = circleIndex`. Walk input lanes with an output cursor `j` (starts 0):

| Case | Path | Cite |
|---|---|---|
| Input lane `i` is this commit, `i == c` | nothing here; `j++` | H:148-165 |
| Input lane `i` is this commit, `i != c` (extra child converging) | `M X(i) 0 A 11 11 0 0 1 11*i 11 H X(c)` in that lane's color | H:150-162 |
| Other lane, same id as `output[j]`, `i == j` | straight `M X(i) 0 V 22`; `j++` | H:168-173, 198 |
| Other lane, same id as `output[j]`, `i != j` (shift left) | `M X(i) 0 V 6 A 5 5 0 0 1 X(i)-5 11 H X(j)+5 A 5 5 0 0 0 X(j) 16 V 22`; `j++` | H:174-198 |
| Other lane with no matching output (only after a root commit) | not drawn | H:168 |
| Each extra parent `k>=1` (lane `p` = last output index with that id) | `M 11*p 11 A 11 11 0 0 1 X(p) 22 M 11*p 11 H X(c)` in the parent lane color | H:203-224 |
| Line into node | `M X(c) 0 V 11` in the input lane color, if the commit was expected | H:226-230 |
| Line out of node | `M X(c) 11 V 22` in `circleColor`, if it has parents | H:232-236 |

### 3.3 Node styles (H:238-269 + CSS:166-210)

All circles also get `stroke: var(--vscode-sideBar-background)` (a halo that separates the node from lines, CSS:178-180).

| Kind | SVG | Looks like |
|---|---|---|
| Normal commit | `circle r=5 fill=color stroke-width=2` | filled dot |
| Merge (≥2 parents) | `r=6 fill=color` + `r=3 fill=color stroke-width=2` (halo stroke) | ring around a smaller dot (background gap r 2..4) |
| HEAD (`kind=HEAD`) | `r=7 fill=color sw=2` + `r=2 sw=4`, last circle filled with sideBar background | hollow ring (colored band r 4..7, background inside) |
| Incoming / Outgoing | `r=7 fill=color sw=2` + `r=5 sw=3` + dashed `r=5 sw=1 stroke=color dasharray 4,2`, last circle filled with background | ring with dashed inner circle |

State CSS: on row hover the first circle's halo goes transparent and the 2nd circle's stroke / hollow fill switch to `list.hoverBackground`; on selected+focused they use `list.activeSelectionBackground`, on focused `list.inactiveSelectionBackground` (CSS:172-210). When a commit row is **expanded**, its last path (the line out of the node) becomes 3 px (CSS:156-158), and file rows below draw the open lanes with the commit's lane at 3 px (VP:821-831, H:284-287), so the expanded commit's lane looks highlighted.

### 3.4 Row content (VP:536-581, CSS:146-271)

Layout: `[graph svg][subject  author][badges][inline actions]`, flex, 22 px.

- Label: `subject` as name and `author` as dimmed description (IconLabel); HEAD row is bold (`font-weight 600`, CSS:261-267). Type-to-filter highlights matches in message/author (VP:703-712, 996-1005).
- Inline action (on hover/focus only): "Open Changes" `$(diff-multiple)` (VP:361-380, CSS:374-388).

Badges (`_renderBadges`, VP:587-662; CSS:212-248):

| Rule | Detail |
|---|---|
| First ref, if colored | its own badge: icon + full name (max 100 px, ellipsis) |
| Remaining refs | grouped by color, then by icon; one badge per group = optional count (if >1) + icon only |
| Uncolored refs | hidden unless `scm.graph.badges = "all"` (default `"filter"`, CON:400-409) |
| Style | `border-radius:10px; line-height:18px; font-size:12px`; colored: bg = ref color, fg = `historyItemHoverLabelForeground`; uncolored: bg `badge.background`, fg `foreground`; icons `target` (HEAD), `git-branch`, `cloud`, `tag` |

### 3.5 Hover tooltip

Delayed hover to the right of the row, compact, with pointer (VP:556-560, 664-701). Sections, each separated by `---` (HOV:35-62, 64-126, 210-240; H:561-613):

| # | Content |
|---|---|
| 1 | avatar (20 px) or `$(account)`, **author** as `mailto:` link, `, $(history) <relative time> (<long date>)`; co-authors with "(Co-author)"; full commit message as markdown (one paragraph per line, HTML and image syntax escaped) |
| 2 | `N files changed, X insertions(+), Y deletions(-)` (additions/deletions colored with the hover tokens) |
| 3 | ref pills (added by the core, not the extension): each `span` with the ref color, rounded 10 px, icon + name |
| 4 | commands: `$(git-commit) <shortHash>` → "Open Commit" (`git.viewCommit`), `$(copy)` → "Copy Commit Hash", then ` \| ` + remote provider commands (e.g. open on GitHub) |

---

## 4. Interactions

### 4.1 Clicks and expansion

| Target | Action | Cite |
|---|---|---|
| Commit row click | expands/collapses the commit to show its changed files (no editor opens; `onDidOpen` ignores commits). Single selection only | VP:2274-2283, 2329-2351 |
| Inline "Open Changes" / context "Open Changes" | multi-file diff editor of `parent[0]..commit`, title `"<shortId> - <subject>"` | VP:361-438, `util.ts:189-191` |
| ... on Incoming / Outgoing | multi-diff `mergeBase..remoteRef`, title `"Incoming Changes - main ↔ origin/main"`; outgoing `mergeBase..currentRef`, title `"Outgoing Changes - origin/main ↔ main"` | VP:396-413 |
| Hover "$(git-commit) abc1234" | `git.viewCommit`: same multi-diff, title `"<shortId> - <subject>"` (root commit diffs against the empty tree) | `extensions/git/src/commands.ts:5164-5178` |
| File row click | diff editor `name (parentShort) ↔ name (shortId)`; added file → plain editor `name (shortId)`; deleted → `name (parentShort)` | VP:117-155, 2332-2336 |
| File row inline / context "Open File" `$(go-to-file)` | opens the file at that commit | VP:440-481 |
| Load More row click | loads next page (only when `pageOnScroll` is false) | VP:2344-2349 |
| Drag a commit | drops a commit attachment into chat | VP:1257-1335 |

Files of a commit (HP:340-370, REPO:1185-1197, GIT:1991-2006): `git diff --raw --numstat --diff-filter=ADMR -z --find-renames=<git.similarityThreshold, 50>% <parent0>...<commit> --`; root commit uses `diff-tree` against the empty tree (`git hash-object -t tree /dev/null`, REPO:2299-2306). Merge commits are diffed against the **first parent only**. Files show the A/M/D/R decoration letter and color. List vs tree mode follows "View as List/Tree" (default from `scm.defaultViewMode`, stored in `scm.graphView.viewMode`), folders compacted by `scm.compactFolders`; list sorts by path, tree puts folders first then names (VP:1036-1071, 1158-1174, 1574-1592).

### 4.2 Commit context menu (`scm/historyItem/context`)

Order = group name (alphabetical) then `@order`. Incoming/Outgoing rows have no menu (VP:2357-2361).

| Group | Item | Command | Enablement / when |
|---|---|---|---|
| `0_view` | Open Changes | `workbench.scm.action.graph.viewChanges` | always (VP:374-377) |
| `1_checkout` | Checkout ▸ (submenu of this commit's refs) | `git.graph.checkout` | commit has refs (see 4.3) |
| `1_checkout` | Checkout (Detached) | `git.graph.checkoutDetached` | `!operationInProgress` |
| `2_branch` | Create Branch... | `git.branch` (from this commit) | |
| `2_branch` | Delete Branch ▸ | `git.graph.deleteBranch` | commit has a `refs/heads/` or `refs/remotes/` ref |
| `3_tag` | Create Tag... | `git.createTag` (at this commit) | |
| `3_tag` | Delete Tag ▸ | `git.graph.deleteTag` | commit has a `refs/tags/` ref |
| `4_modify` | Cherry Pick | `git.graph.cherryPick` | |
| `5_compare` | Compare with Remote | `git.graph.compareWithRemote` | `scmCurrentHistoryItemRefHasRemote` |
| `5_compare` | Compare with Merge Base | `git.graph.compareWithMergeBase` | `scmCurrentHistoryItemRefHasBase` |
| `5_compare` | Compare with... | `git.graph.compareRef` (ref quick pick) | |
| `9_copy` | Copy Commit Hash | `git.copyCommitId` | `!listMultiSelection` |
| `9_copy` | Copy Commit Message | `git.copyCommitMessage` | `!listMultiSelection` |
| `z_chat` | Add to Chat / Explain Changes | core chat actions | chat enabled (CHAT:257-291) |

Git menu entries: PKG:2690-2736; labels: NLS:72, 85, 132-133, 142-149.

### 4.3 Ref submenus (`scm/historyItemRef/context`, PKG:2737-2752)

When the right-clicked commit has refs, VS Code turns each ref-level action into a submenu on the commit menu (same title, group and order) whose items are the commit's refs that pass the action's `when` (context key `scmHistoryItemRef` = ref id), grouped by ref category (VP:2369-2429).

| Group | Submenu | Applies to | Behaviour |
|---|---|---|---|
| `1_checkout@1` | Checkout | all refs | branch/tag: `checkout <name>`; remote branch: checkout its tracking branch, or create one (`commands.ts:2863-2890`) |
| `2_branch@2` | Delete Branch | `refs/heads/*`, `refs/remotes/*` | refuses the current branch / its upstream (`commands.ts:3196-3215`) |
| `3_tag@2` | Delete Tag | `refs/tags/*` | `git tag -d` (`commands.ts:3865-3871`) |

### 4.4 Title bar (`scm/history/title`)

Shown only when the section is expanded (VP:1906-1910). Left to right:

| Order | Item | Icon / label | Condition | Cite |
|---|---|---|---|---|
| 0 | Repository Picker | `$(repo)` + repo name | >1 repo and `scm.repositories.selectionMode = multiple` | VP:236-258 |
| 1 | History Item Reference Picker | `$(git-branch)` + "Auto" / "All" / ref name / "{n} Items" | enabled when the graph has items | VP:260-280, 185-234 |
| 2 | Go to Current History Item | `$(target)` | current ref is in the filter; pages until HEAD is loaded, then reveals and selects it centered | VP:282-304, 2205-2240 |
| 900 | Fetch From All Remotes | `$(git-fetch)` | | PKG:2669-2672 |
| 901 | Pull | `$(repo-pull)` | enabled if current ref in filter and has upstream | PKG:654-660, 2674-2677 |
| 902 | Push | `$(repo-push)` | has upstream | PKG:703-709, 2679-2682 |
| 903 | Publish Branch... | `$(cloud-upload)` | no upstream | PKG:752-757, 2684-2687 |
| 1000 | Refresh | `$(refresh)` | | VP:306-325 |
| `...` | View as List / View as Tree (checked) | | | VP:327-359 |

### 4.5 Settings

| Setting | Default | Effect |
|---|---|---|
| `scm.graph.pageSize` | 50 (1..1000) | commits per page |
| `scm.graph.pageOnScroll` | true | auto-load when the Load More row is rendered |
| `scm.graph.badges` | `filter` | `all` also shows grey badges for refs outside the filter |
| `scm.graph.showIncomingChanges` | true | Incoming Changes row |
| `scm.graph.showOutgoingChanges` | true | Outgoing Changes row |
| `git.commitShortHashLength` | 7 | `displayId` length |

Defined at CON:388-419; `git.commitShortHashLength` at PKG:4116-4121.

---

## 5. Comparison with `orca-git-graph-diff/src/graph-layout.ts`

It is **not** the same algorithm. It is a "Git Graph" (mhutchie) style layout.

| Aspect | VS Code (`H`) | orca-git-graph-diff |
|---|---|---|
| Lane storage | dense array, rebuilt per row; lanes shift left when one ends | sparse array with `null` holes; lanes keep their column, trailing nulls trimmed (graph-layout.ts:66-91) |
| New branch tip | new lane at the right end | first free hole (`findFreeLane`, :76-85) |
| Merge parent | always a new rightmost lane | reuses a lane already waiting for that parent, else free hole near `commitLane+1` (:213-231) |
| First parent already tracked on the left | duplicate lanes converge at the parent row | branch curves left into the existing lane immediately (:190-202) |
| Colors | 5-color palette + fixed ref colors (current/upstream/base) inherited down first-parent chains | 10-color palette by allocation order, no ref awareness (:3-14) |
| Output | per row `inputSwimlanes`/`outputSwimlanes` (renderer derives edges) | per row `topEdges`/`bottomEdges` + `maxLanes` |
| Geometry | 22 px rows, 11 px lanes, arcs (r 5 / 11) | 28 px rows, 14 px lanes, cubic béziers (panel.ts:18-19, 740-752) |
| Synthetic rows | Incoming/Outgoing vs upstream (dashed node) | "Uncommitted" row with dashed edge to HEAD (:104-129) |
| Data | refs of filter via `--stdin`, `-n50 --skip`, `--topo-order --decorate=full`, full message + shortstat | `--branches --remotes --tags HEAD` (≈ "All"), `--max-count=limit+1` (default 150), subject only (git.ts:826-846) |
| Root commit mid-list | all lanes end (quirk, H:317) | handled (only that lane ends) |

### Recommendation

- **Port VS Code's layout and renderer, don't reuse `graph-layout.ts`.** The goal is visual parity; different lane allocation, merge handling, colors and curves would show on any repo with merges. The code to port is small and pure: `toISCMHistoryItemViewModelArray` + `addIncomingOutgoingChangesHistoryItems` + `compareHistoryItemRefs` (H:293-559, about 270 lines) and `renderSCMHistoryItemGraph` / placeholder (H:71-291, about 220 lines). The only VS Code helpers are `deepClone` (object spread is enough), `rot` (`((a % b) + b) % b`) and `findLastIdx`. Port T (11 tests) as fixtures.
- Licensing: VS Code is MIT; keep the Microsoft copyright + MIT notice in the ported files (or a NOTICE file). orca-git-graph-diff is MIT too (© 2026 Huang Minghao), so reusing its `git.ts` helpers (SSH batching, parsing) is fine with attribution.
- Run the layout in the webview over all loaded commits (as VS Code does); the worker only returns raw commits per page. A 50-commit page with full messages and shortstat is far below the 1 MiB response cap; the per-row swimlane arrays grow with lanes × rows, so don't send them over the wire.
- Decide explicitly: (a) keep VS Code's root-commit quirk for parity or fix it; (b) drop Orca's "Uncommitted" row to match VS Code (the Changes view already covers it); (c) map `charts.blue` / `charts.purple` to Orca theme variables, falling back to fixed hex values if Orca doesn't expose them.
