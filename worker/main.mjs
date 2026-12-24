// Source Control worker. Runs in Orca's separate Node process (trusted-worker).
// Finds every Git repository inside the focused workspace folder (like VS Code's
// multi-repo Source Control) and runs `git` with fixed argument lists, locally via spawn
// (never a shell) or over `ssh <alias>` for workspaces on SSH hosts (see runner.mjs).
// The panel only names an action, a repository from the last scan, repository-relative
// paths and names that are checked against git itself.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { MAX_REPOS, hostResolver, isSafeAlias, localHost, runOrcaJson, sshHost } from './runner.mjs'
import { iconThemeReader } from './icons.mjs'

const MAX_DIFF = 200_000
// VS Code dùng git.statusLimit 10000; ở đây thấp hơn để một repo vẫn nằm dưới trần 1 MiB của panel ↔ worker.
export const STATUS_LIMIT = 5000
const UNTRACKED_RETRY_MS = 10 * 60_000
const MAX_COUNTED_UNTRACKED = 200
const MAX_IMAGE = 10 * 1024 * 1024
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif' }
export const imageMime = (file) => IMAGE_MIME[file.split('.').pop().toLowerCase()] ?? null
const MAX_OUTPUT = 300
const NET = 120_000
const CLONE = 600_000
const SEP = '\u001f' // field separator in our --format strings
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/ // remote names and clone folders

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

const LOCAL = localHost()
/** git trên máy này (dùng cho test và repo local). */
export const git = LOCAL.git
/** Repo local tại hoặc dưới `root`. */
export const findRepos = LOCAL.findRepos

// Parse `git status --porcelain=v2 --branch -z`. Như VS Code, chỉ giữ `limit` mục đầu và báo `tooMany`.
export function parseStatus(out, limit = STATUS_LIMIT) {
  const r = { branch: null, detached: false, oid: null, upstream: null, ahead: 0, behind: 0, staged: [], changes: [], conflicts: [], tooMany: false }
  const recs = out.split('\0')
  let entries = 0
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i]
    if (!rec) continue
    if (!rec.startsWith('# ') && ++entries > limit) {
      r.tooMany = true
      break
    }
    if (rec.startsWith('# ')) {
      const [, key, ...rest] = rec.split(' ')
      const val = rest.join(' ')
      if (key === 'branch.oid') r.oid = val === '(initial)' ? null : val.slice(0, 7)
      else if (key === 'branch.head') {
        r.detached = val === '(detached)'
        r.branch = r.detached ? null : val
      } else if (key === 'branch.upstream') r.upstream = val
      else if (key === 'branch.ab') {
        const m = val.match(/^\+(\d+) -(\d+)$/)
        if (m) [r.ahead, r.behind] = [Number(m[1]), Number(m[2])]
      }
      continue
    }
    const type = rec[0]
    if (type === '?') {
      r.changes.push({ path: rec.slice(2), status: 'U', untracked: true })
      continue
    }
    if (type !== '1' && type !== '2' && type !== 'u') continue
    const parts = rec.split(' ')
    const xy = parts[1]
    const p = parts.slice(type === '1' ? 8 : type === '2' ? 9 : 10).join(' ')
    const orig = type === '2' ? recs[++i] : undefined
    if (type === 'u') {
      r.conflicts.push({ path: p, status: '!', xy })
      continue
    }
    if (xy[0] !== '.') r.staged.push({ path: p, status: xy[0], ...(orig ? { orig } : {}) })
    if (xy[1] !== '.') r.changes.push({ path: p, status: xy[1] })
  }
  return r
}

// `git for-each-ref --format=%(HEAD)SEP%(refname)SEP%(upstream:short)SEP%(upstream:track)SEP%(objectname) refs/heads refs/remotes refs/tags` (dòng tag bị bỏ qua, chỉ dùng cho refsKey)
export function parseRefs(out) {
  const local = []
  const remote = []
  for (const line of out.split('\n')) {
    if (!line) continue
    const [head, ref, upstream, track] = line.split(SEP)
    if (ref.startsWith('refs/heads/')) {
      local.push({ name: ref.slice(11), current: head === '*', upstream: upstream || null, gone: track === '[gone]' })
    } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
      remote.push({ name: ref.slice(13) })
    }
  }
  return { local, remote }
}

// `git stash list --format=%gdSEP%s`
export function parseStashes(out) {
  return out.split('\n').filter(Boolean).map((line) => {
    const [ref, message] = line.split(SEP)
    return { index: Number(ref.match(/\{(\d+)\}/)?.[1] ?? 0), message }
  })
}

// `git log --format=%hSEP%sSEP%anSEP%arSEP%D`
export function parseLog(out) {
  return out.split('\n').filter(Boolean).map((line) => {
    const [hash, subject, author, when, refs] = line.split(SEP)
    return { hash, subject, author, when, refs: refs || '' }
  })
}

// `--name-status -z`: status, path (renames and copies: status, old path, new path).
export function parseNameStatus(out) {
  const t = out.split('\0')
  const files = []
  for (let i = 0; i + 1 < t.length && t[i]; ) {
    const status = t[i][0]
    if (status === 'R' || status === 'C') { files.push({ status, orig: t[i + 1], path: t[i + 2] }); i += 3 }
    else { files.push({ status, path: t[i + 1] }); i += 2 }
  }
  return files
}

// `git blame --line-porcelain`: one entry per line with its commit, author, time and summary.
export function parseBlame(out) {
  const lines = []
  const rows = out.split('\n')
  let cur = null
  for (const row of rows) {
    if (cur === null) {
      const m = /^([0-9a-f]{40,64}) \d+ \d+/.exec(row)
      if (m) cur = { hash: m[1] }
    } else if (row.startsWith('\t')) {
      lines.push({ hash: cur.hash, author: cur.author ?? '', time: Number(cur['author-time'] ?? 0), summary: cur.summary ?? '', text: row.slice(1) })
      cur = null
    } else {
      const sp = row.indexOf(' ')
      if (sp > 0) cur[row.slice(0, sp)] = row.slice(sp + 1)
    }
  }
  return lines
}

// A clone URL or path git may fetch from: no options, no whitespace, no
// command-running transports.
// Splits `git diff` output for one file into its header and hunks, each hunk ending in a newline.
export function splitHunks(diff) {
  const lines = diff.split('\n')
  const start = lines.findIndex((l) => l.startsWith('@@'))
  if (start < 0) return { header: '', hunks: [] }
  const hunks = []
  for (const l of lines.slice(start)) {
    if (l.startsWith('@@')) hunks.push([l])
    else hunks[hunks.length - 1].push(l)
  }
  for (const h of hunks) while (h.length > 1 && h[h.length - 1] === '') h.pop()
  return { header: lines.slice(0, start).join('\n') + '\n', hunks: hunks.map((h) => h.join('\n') + '\n') }
}

// ---------- Graph (port của extensions/git/src/git.ts + historyProvider.ts, VS Code dd9b3dd) ----------

export const GRAPH_LOG_FORMAT = '%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B'
const SHORTSTAT_RE = /^\n (\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\n?/

// Một token của `%D` (`--decorate=full`) thành ref như VS Code (HP:492-541); null nếu bỏ qua.
function parseDecoration(token) {
  const t = token.trim()
  if (!t || t === 'HEAD' || /^refs\/remotes\/[^/]+\/HEAD$/.test(t)) return null
  if (t.startsWith('HEAD -> refs/heads/')) return { id: t.slice(8), name: t.slice(19), category: 'branches', icon: 'target' }
  if (t.startsWith('refs/heads/')) return { id: t, name: t.slice(11), category: 'branches', icon: 'branch' }
  if (t.startsWith('refs/remotes/')) return { id: t, name: t.slice(13), category: 'remote branches', icon: 'cloud' }
  if (t.startsWith('tag: refs/tags/')) return { id: t.slice(5), name: t.slice(15), category: 'tags', icon: 'tag' }
  return null
}
const REF_ORDER = { branches: 0, 'remote branches': 1, tags: 2 }
const compareRefs = (a, b) => REF_ORDER[a.category] - REF_ORDER[b.category] || a.name.localeCompare(b.name)

/** Parse output của `git log --format=GRAPH_LOG_FORMAT -z --shortstat`. */
export function parseGraphLog(out, shortHashLength = 7) {
  const items = []
  for (let chunk of out.split('\0')) {
    const stat = SHORTSTAT_RE.exec(chunk)
    if (stat) {
      const last = items.at(-1)
      if (last) last.statistics = { files: Number(stat[1]), insertions: Number(stat[2] ?? 0), deletions: Number(stat[3] ?? 0) }
      chunk = chunk.slice(stat[0].length)
    }
    if (!/^[0-9a-f]{40,64}\n/.test(chunk)) continue
    const lines = chunk.split('\n')
    const [id, author, authorEmail, authorTime, , parents, refs] = lines
    const message = lines.slice(7).join('\n').replace(/\n+$/, '')
    items.push({
      id,
      parentIds: parents ? parents.split(' ') : [],
      subject: message.split('\n')[0],
      message,
      displayId: id.slice(0, shortHashLength),
      author,
      authorEmail,
      timestamp: Number(authorTime) * 1000,
      references: (refs ? refs.split(',') : []).map(parseDecoration).filter(Boolean).sort(compareRefs)
    })
  }
  return items
}

// `git for-each-ref --format=%(refname)SEP%(objectname)SEP%(*objectname)`: mọi ref kèm commit nó trỏ tới.
export function parseRefList(out) {
  const refs = []
  for (const line of out.split('\n')) {
    const [id, oid, peeled] = line.split(SEP)
    if (!id || !oid) continue
    const revision = peeled || oid
    if (id.startsWith('refs/heads/')) refs.push({ id, name: id.slice(11), revision, category: 'branches', icon: 'branch' })
    else if (id.startsWith('refs/remotes/') && !id.endsWith('/HEAD')) refs.push({ id, name: id.slice(13), revision, category: 'remote branches', icon: 'cloud' })
    else if (id.startsWith('refs/tags/')) refs.push({ id, name: id.slice(10), revision, category: 'tags', icon: 'tag' })
  }
  return refs.sort(compareRefs)
}

export function checkUrl(url) {
  if (typeof url !== 'string') return false
  return url.length > 0 && url.length <= 2000 && !url.startsWith('-') && !/[\s\0]/.test(url) && !/^(ext|fd)::/i.test(url)
}

// "git@github.com:org/repo.git" -> "repo"
export function cloneDirName(url) {
  const last = url.replace(/[/\\]+$/, '').split(/[/\\:]/).pop() || ''
  return last.replace(/\.git$/, '')
}

// `git diff --numstat -z`: path -> { add, del } (null với file nhị phân). Rename: "A\tD\t\0old\0new\0", lấy path mới.
export function parseNumstat(out) {
  const counts = new Map()
  const t = out.split('\0')
  for (let i = 0; i < t.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(t[i])
    if (!m) continue
    let file = m[3]
    if (!file) { file = t[i + 2]; i += 2 }
    if (file) counts.set(file, m[1] === '-' ? null : { add: Number(m[1]), del: Number(m[2]) })
  }
  return counts
}

// `git grep --no-index -I -c -z '' -- files`: số dòng của file untracked (file nhị phân bị bỏ qua).
export function parseLineCounts(out) {
  const counts = new Map()
  for (const line of out.split('\n')) {
    const z = line.lastIndexOf('\0')
    if (z > 0) counts.set(line.slice(0, z), Number(line.slice(z + 1)))
  }
  return counts
}

// A repository-relative path that stays inside the repository. `P`: path.posix for SSH repos.
export function safeRelPath(repo, p, P = path) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0') || P.isAbsolute(p)) return false
  const abs = P.resolve(repo, p)
  return abs.startsWith(repo + P.sep)
}

export default function activate(orca, { resolveAlias = hostResolver(), makeSshHost = sshHost, iconTheme = iconThemeReader(), statusTimeoutMs: STATUS_TIMEOUT = 20_000, runOrcaFile = runOrcaJson } = {}) {
  let knownRepos = new Set()
  let root = null // the focused folder, for Clone
  let workspaceId = null // ...and its Orca id, for editor.open
  let host = LOCAL // where root and knownRepos live: this machine or an SSH host
  const sshHosts = new Map() // alias -> host (giữ chung hàng đợi phiên ssh)
  const gitIn = (cwd, args, opts) => host.git(cwd, args, opts)
  const busy = new Set()
  const output = [] // every command we ran, for "Show Git Output"

  function record(cwd, args, r) {
    output.push({ at: Date.now(), repo: cwd, cmd: `git ${args.join(' ')}`, code: r.code, text: (r.stdout + r.stderr).trim().slice(-4000) })
    if (output.length > MAX_OUTPUT) output.splice(0, output.length - MAX_OUTPUT)
  }

  async function readSettings() {
    try {
      const { settings } = await orca.host.call('settings.get', {})
      return settings ?? {}
    } catch {
      return {}
    }
  }

  async function focusedWorkspace() {
    const ctx = await orca.host.call('workspace.readContext', {})
    if (!ctx) return null
    const { workspaces } = await orca.host.call('workspace.list', {})
    let row = workspaces.find((w) => ctx.workspaceId && w.id === ctx.workspaceId)
    if (!row && ctx.workspaceId) {
      // Tra environment trước khi ghép theo tên: workspace remote `main` và workspace local `main` trùng cả tên lẫn nhánh.
      const envWs = await environmentWorkspace(ctx.workspaceId).catch(() => null)
      if (envWs) return envWs
    }
    row ??= workspaces.find((w) => w.name === ctx.displayName && w.branch === ctx.branch)
    if (!row) return { name: ctx.displayName, path: null, remote: false }
    const remote = row.hostId != null && row.hostId !== 'local'
    const alias = remote ? await resolveAlias(row.hostId) : null
    return { id: row.id, name: row.name, kind: row.kind, path: row.path, remote, ...(alias ? { host: alias } : {}), ...(remote && !alias ? { unreachable: true } : {}) }
  }
  // Workspace trên một Orca environment (Orca runtime chạy ở máy khác, vd. svbantru): `workspace.list` chỉ có
  // workspace của runtime máy này, và context chỉ có id. Tra id đó trong `orca worktree list --environment <tên>`
  // để lấy path; git chạy qua `ssh <tên environment>` như workspace SSH. Kết quả nhớ theo id.
  const envWorkspaces = new Map() // workspaceId -> { at, ws }
  async function environmentWorkspace(id) {
    const hit = envWorkspaces.get(id)
    if (hit && (hit.ws || Date.now() - hit.at < 30_000)) return hit.ws
    const envs = ((await runOrcaFile(['host', 'list']))?.hosts ?? []).filter((h) => h.kind === 'environment' && isSafeAlias(h.name))
    const found = await Promise.all(envs.map(async (env) => {
      const rows = (await runOrcaFile(['worktree', 'list', '--environment', env.name], 15_000))?.worktrees ?? []
      const row = rows.find((w) => w.id === id || (w.identity?.key && `identity:${w.identity.key}` === id))
      return row ? { env, row } : null
    }))
    const match = found.find(Boolean)
    let ws = null
    if (match) {
      const alias = await resolveAlias(`runtime:${match.env.id}`)
      ws = { id, name: match.row.displayName, kind: 'worktree', path: match.row.path, remote: true, ...(alias ? { host: alias } : { unreachable: true }) }
    }
    envWorkspaces.set(id, { at: Date.now(), ws })
    return ws
  }

  // realpath + tìm repo của workspace: nhớ 30s (qua SSH là 2 round trip mỗi lần poll). Clone xoá cache.
  const scans = new Map() // `${alias}|${path}|${depth}` -> { at, p }
  function scanRepos(h, dir, depth) {
    const key = `${h.alias ?? ''}|${dir}|${depth}`
    const hit = scans.get(key)
    if (hit && Date.now() - hit.at < 30_000) return hit.p
    const p = (async () => { const real = await h.realpath(dir); return { dir: real, found: await h.findRepos(real, depth) } })()
    p.catch(() => scans.delete(key))
    scans.set(key, { at: Date.now(), p })
    return p
  }

  // Host chạy git cho workspace: LOCAL, host SSH theo alias, hoặc null khi không với tới được.
  function hostOf(workspace) {
    if (!workspace.remote) return LOCAL
    if (!workspace.host) return null
    if (!sshHosts.has(workspace.host)) sshHosts.set(workspace.host, makeSshHost(workspace.host))
    return sshHosts.get(workspace.host)
  }

  // 'merge', 'rebase', 'cherry-pick' or 'revert' while one is stopped (usually on conflicts), else null.
  async function repoState(repo) {
    const r = await gitIn(repo, ['rev-parse', '--git-path', 'MERGE_HEAD', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply',
      '--git-path', 'CHERRY_PICK_HEAD', '--git-path', 'REVERT_HEAD'])
    if (r.code !== 0) return null
    const paths = r.stdout.trim().split('\n').map((p) => host.path.resolve(repo, p))
    const [merge, rebaseMerge, rebaseApply, pick, revert] = await host.existsMany(paths)
    if (rebaseMerge || rebaseApply) return 'rebase'
    if (pick) return 'cherry-pick'
    if (revert) return 'revert'
    return merge ? 'merge' : null
  }

  // `git status` có file untracked. Git chỉ in sau khi duyệt hết cây thư mục, nên repo khổng lồ (vd. `git init` ở ~)
  // có thể mất vài phút; quá STATUS_TIMEOUT thì bỏ untracked (`-uno`) và nhớ repo đó trong UNTRACKED_RETRY_MS.
  const slowUntracked = new Map() // `${alias}|${repo}` -> lúc bắt đầu bỏ untracked
  async function gitStatus(h, repo) {
    const key = `${h.alias ?? ''}|${repo}`
    const base = ['status', '--porcelain=v2', '--branch', '-z']
    if (Date.now() - (slowUntracked.get(key) ?? -Infinity) > UNTRACKED_RETRY_MS) {
      const r = await h.git(repo, [...base, '--untracked-files=all'], { timeoutMs: STATUS_TIMEOUT })
      if (!r.timedOut) return { ...r, untrackedSkipped: false }
      slowUntracked.set(key, Date.now())
      orca.log(`git status in ${repo} took over ${STATUS_TIMEOUT / 1000}s; untracked files are skipped for now`)
    }
    return { ...(await h.git(repo, [...base, '--untracked-files=no'], { timeoutMs: STATUS_TIMEOUT })), untrackedSkipped: true }
  }

  // Số dòng +/- cho từng file (như Source Control của Orca): unstaged = index↔working tree, staged = HEAD↔index,
  // untracked = số dòng của file (tối đa MAX_COUNTED_UNTRACKED file).
  async function withLineCounts(repo, st) {
    const untracked = st.changes.filter((f) => f.untracked).map((f) => f.path).slice(0, MAX_COUNTED_UNTRACKED)
    const [wt, idx, lines] = await Promise.all([
      st.changes.some((f) => !f.untracked) ? gitIn(repo, ['diff', '--numstat', '-z']) : null,
      st.staged.length ? gitIn(repo, ['diff', '--cached', '--numstat', '-z', '-M']) : null,
      untracked.length ? gitIn(repo, ['grep', '--no-index', '-I', '-c', '-z', '', '--', ...untracked]) : null
    ])
    const wtCounts = wt?.code === 0 ? parseNumstat(wt.stdout) : new Map()
    const idxCounts = idx?.code === 0 ? parseNumstat(idx.stdout) : new Map()
    const lineCounts = lines?.code === 0 ? parseLineCounts(lines.stdout) : new Map()
    const put = (f, c) => (c ? { ...f, add: c.add, del: c.del } : f)
    return {
      ...st,
      staged: st.staged.map((f) => put(f, idxCounts.get(f.path))),
      changes: st.changes.map((f) => (f.untracked
        ? (lineCounts.has(f.path) ? { ...f, add: lineCounts.get(f.path), del: 0 } : f)
        : put(f, wtCounts.get(f.path))))
    }
  }

  // Nhóm "Committed" (như Source Control của Orca): file khác giữa merge base với nhánh base và HEAD.
  // Base: config `branch.<b>.vscode-merge-base` → reflog "Created from" → <remote mặc định>/HEAD → main/master local.
  // Ẩn khi đang đứng trên chính nhánh base. Cache theo (HEAD, base) nên mỗi lần poll chỉ tốn một `rev-parse`.
  const baseCache = new Map() // repo -> { branch, at, ref, twin }
  // Lookup ít đổi (config merge-base, reflog lúc tạo nhánh, HEAD của remote): nhớ promise 60s, dùng chung cho Committed và Graph.
  // Qua SSH mỗi lệnh là một round trip; `git reflog` của nhánh lâu năm có thể mất vài trăm ms.
  const slowLookups = new Map()
  function gitCached(repo, args) {
    const key = `${host.alias ?? ''}|${repo}|${args.join('\0')}`
    const hit = slowLookups.get(key)
    if (hit && Date.now() - hit.at < 60_000) return hit.p
    if (slowLookups.size > 500) slowLookups.clear()
    const p = gitIn(repo, args)
    slowLookups.set(key, { at: Date.now(), p })
    return p
  }
  const committedCache = new Map() // repo -> { key, value }
  async function committedBase(repo, branch) {
    const hit = baseCache.get(repo)
    if (hit && hit.branch === branch && Date.now() - hit.at < 60_000) return hit
    const list = await gitIn(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
    const refs = new Set(list.stdout.split('\n').filter(Boolean))
    const asRef = (name) => [name, `refs/remotes/${name}`, `refs/heads/${name}`].find((r) => refs.has(r)) ?? null
    let ref = null
    const cfg = await gitCached(repo, ['config', '--get', `branch.${branch}.vscode-merge-base`])
    if (cfg.code === 0) ref = asRef(cfg.stdout.trim())
    if (!ref) {
      const reflog = await gitCached(repo, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`])
      const created = reflog.code === 0 ? /^branch: Created from (\S+)/.exec(reflog.stdout.trim().split('\n').at(-1) ?? '') : null
      if (created && created[1] !== 'HEAD') ref = asRef(created[1])
    }
    if (!ref) {
      const remotes = (await gitCached(repo, ['remote'])).stdout.split('\n').filter(Boolean)
      const def = remotes.includes('origin') ? 'origin' : remotes[0]
      const sym = def ? await gitCached(repo, ['symbolic-ref', '-q', `refs/remotes/${def}/HEAD`]) : null
      if (sym?.code === 0) ref = asRef(sym.stdout.trim())
    }
    if (!ref) ref = ['refs/heads/main', 'refs/heads/master'].find((r) => refs.has(r)) ?? null
    const short = ref?.replace(/^refs\/(heads|remotes)\//, '')
    if (ref === `refs/heads/${branch}` || short?.split('/').pop() === branch) ref = null
    // Bản remote/local cùng tên của base (main ↔ origin/main) để Committed chọn mốc rẽ nhánh gần hơn.
    const twin = ref ? await refTwin(repo, ref, (id) => refs.has(id)) : null
    const entry = { branch, at: Date.now(), ref, twin }
    baseCache.set(repo, entry)
    return entry
  }
  // Base có hai bản (main local và origin/main): main local có thể tụt sau (chưa pull, nhánh đã rebase lên origin/main) hoặc
  // đi trước (commit chưa push). Lấy bản cho merge base gần HEAD hơn để diff chỉ còn commit của riêng nhánh, như PR.
  async function committedChanges(repo, st) {
    if (!st.branch || st.detached || !st.oid) return null
    const { ref, twin } = await committedBase(repo, st.branch)
    if (!ref) return null
    const refs = [ref, twin].filter(Boolean)
    const revs = await gitIn(repo, ['rev-parse', 'HEAD', ...refs])
    if (revs.code !== 0) return null
    const [head, ...baseOids] = revs.stdout.trim().split('\n')
    const key = [head, ...baseOids].join('|')
    const hit = committedCache.get(repo)
    if (hit && hit.key === key) return hit.value
    const mbs = (await Promise.all(baseOids.map((oid) => gitIn(repo, ['merge-base', head, oid])))).map((r) => (r.code === 0 ? r.stdout.trim() : null))
    let pick = mbs[0] ? 0 : mbs[1] ? 1 : -1
    if (pick === 0 && mbs[1] && mbs[1] !== mbs[0]) {
      const older = await gitIn(repo, ['merge-base', '--is-ancestor', mbs[0], mbs[1]])
      if (older.code === 0) pick = 1
    }
    let value = null
    if (pick >= 0) {
      const from = mbs[pick]
      const [names, nums] = await Promise.all([
        gitIn(repo, ['diff', '--name-status', '-z', '-M', from, head]),
        gitIn(repo, ['diff', '--numstat', '-z', '-M', from, head])
      ])
      const counts = parseNumstat(nums.stdout)
      const files = parseNameStatus(names.stdout).map((f) => (counts.get(f.path) ? { ...f, ...counts.get(f.path) } : f))
      value = { base: refs[pick].replace(/^refs\/(heads|remotes)\//, ''), baseRef: refs[pick], mergeBase: from, files: files.slice(0, STATUS_LIMIT), tooMany: files.length > STATUS_LIMIT }
    }
    committedCache.set(repo, { key, value })
    return value
  }

  // `primary`: worktree chính (git dir == git common dir) hay linked worktree. `family`: host + git common dir, giống nhau
  // ở mọi worktree của một repo, để panel dùng chung Graph. Không đổi suốt đời repo nên nhớ lại; lệnh lỗi (vd. SSH đứt)
  // thì không nhớ, lần poll sau hỏi lại.
  const worktreeCache = new Map()
  async function worktreeInfo(repo, h = host) {
    const key = `${h.alias ?? ''}|${repo}`
    if (worktreeCache.has(key)) return worktreeCache.get(key)
    const r = await h.git(repo, ['rev-parse', '--git-dir', '--git-common-dir'])
    if (r.code !== 0) return { primary: false, family: null }
    const [gitDir, commonDir] = r.stdout.trim().split('\n')
    const info = { primary: gitDir === commonDir, family: `${h.alias ?? ''}|${h.path.resolve(repo, commonDir)}` }
    worktreeCache.set(key, info)
    return info
  }

  async function repoStatus(repo) {
    // Qua SSH mỗi lệnh là một round trip: lệnh không cần kết quả status thì chạy cùng lúc với status.
    const independent = Promise.all([
      gitIn(repo, ['for-each-ref', `--format=%(HEAD)${SEP}%(refname)${SEP}%(upstream:short)${SEP}%(upstream:track)${SEP}%(objectname)`, 'refs/heads', 'refs/remotes', 'refs/tags']),
      gitIn(repo, ['stash', 'list', `--format=%gd${SEP}%s`]),
      gitIn(repo, ['remote']),
      repoState(repo),
      worktreeInfo(repo)
    ])
    independent.catch(() => {}) // status lỗi thì return sớm, không để rejection treo
    const { code, stdout, stderr, timedOut, untrackedSkipped } = await gitStatus(host, repo)
    if (timedOut) return { path: repo, error: `git status took longer than ${STATUS_TIMEOUT / 1000}s, even without untracked files.` }
    if (code !== 0) return { path: repo, error: stderr.trim() || `git status exited with ${code}` }
    const st = parseStatus(stdout)
    const [[refs, stash, remotes, state, worktree], counted, committed] = await Promise.all([independent, withLineCounts(repo, st), committedChanges(repo, st)])
    return {
      path: repo,
      ...counted,
      untrackedSkipped,
      committed,
      state,
      ...worktree,
      branches: refs.code === 0 ? parseRefs(refs.stdout) : { local: [], remote: [] },
      // Dấu vân tay của mọi nhánh local/remote và tag kèm commit nó trỏ tới: main di chuyển ở worktree khác, fetch hay tạo/xoá tag thì panel biết để tải lại Graph.
      refsKey: refs.code === 0 ? createHash('sha1').update(refs.stdout).digest('hex') : null,
      stashes: stash.code === 0 ? parseStashes(stash.stdout) : [],
      remotes: remotes.code === 0 ? remotes.stdout.split('\n').filter(Boolean) : []
    }
  }

  // `skip`: repositories the panel already has and doesn't need fresh (collapsed ones between full
  // checks); they come back as { path, stale: true } so big folders don't run git everywhere each poll.
  orca.panels.handle('scm.status', async ({ skip } = {}) => {
    const workspace = await focusedWorkspace().catch(() => null)
    const h = workspace?.path ? hostOf(workspace) : null
    if (!h) {
      knownRepos = new Set()
      root = workspaceId = null
      return { workspace, repos: [] }
    }
    const { scanDepth = 3, autoFetchMinutes = 0 } = await readSettings()
    const depth = Math.max(0, Math.min(8, Number(scanDepth) || 0))
    const { dir, found } = await scanRepos(h, workspace.path, depth)
    // Đổi host, root và danh sách repo cùng lúc để request đang bay không chạy nhầm host.
    host = h
    root = dir
    workspaceId = workspace.id ?? null
    knownRepos = new Set(found)
    const skipped = new Set(Array.isArray(skip) ? skip : [])
    const repos = await Promise.all(found.map((r) => (skipped.has(r) ? { path: r, stale: true } : repoStatus(r))))
    autoFetch(repos, Number(autoFetchMinutes) || 0)
    lastPanelPoll = Date.now()
    updateStatusBar(workspace, found, repos)
    const res = { workspace, root, repos, truncated: found.length >= MAX_REPOS, statusLimit: STATUS_LIMIT, trash: await canTrash(h), iconTheme: (await iconTheme.current())?.id ?? null }
    if (!skipped.size && workspace.id) remember(lastStatus, workspace.id, res)
    // Tải sẵn trang Graph đầu của repo panel sẽ hiện (repo đầu) khi HEAD đổi, chạy nền: chuyển đi rồi quay lại
    // thì `scm.cached` đã có graph, kể cả khi panel chưa kịp tải.
    const first = repos.find((r) => !r.error && !r.stale && r.oid)
    const shown = first && lastGraph.get(first.path)
    if (first && !(shown?.current?.revision || '').startsWith(first.oid)) graphPage({ repo: first.path, filter: shown?.filter ?? (first.primary ? 'all' : 'auto') }).catch(() => {})
    return res
  })

  // Status và trang Graph đầu lần trước, giữ trong worker (chạy suốt lúc plugin bật): Orca đóng trang panel khi
  // nó bị ẩn, panel mở lại hỏi `scm.cached` để hiện ngay rồi mới refresh.
  const lastStatus = new Map() // workspace id -> response của scm.status
  const lastGraph = new Map() // repo -> response trang đầu của scm.graph
  function remember(map, key, value) {
    map.delete(key)
    map.set(key, value)
    if (map.size > 20) map.delete(map.keys().next().value)
  }
  orca.panels.handle('scm.cached', async () => {
    const workspace = await focusedWorkspace().catch(() => null)
    const status = workspace?.id ? lastStatus.get(workspace.id) : null
    if (!status) {
      // Chưa có gì để hiện: trả lời sớm repo thuộc `family` nào (không chờ git status) để panel biết giữ hay xoá Graph đang hiện.
      const h = workspace?.path ? hostOf(workspace) : null
      if (!h) return null
      const { scanDepth = 3 } = await readSettings()
      const { found } = await scanRepos(h, workspace.path, Math.max(0, Math.min(8, Number(scanDepth) || 0)))
      return { status: null, family: found.length ? (await worktreeInfo(found[0], h)).family : null }
    }
    const repo = status.repos.find((r) => !r.error)?.path
    return { status, graph: repo && lastGraph.has(repo) ? { repo, res: lastGraph.get(repo) } : null }
  })

  // ---------- status bar ----------
  // Branch and change count of the focused folder's repositories. Panel polls keep it fresh; while
  // the panel is closed the worker re-checks every minute with a plain `git status`.
  const summaries = new Map() // repo -> { branch, changes, conflicts, ahead, behind }
  let lastPanelPoll = 0
  let barKey = ''

  function updateStatusBar(workspace, found, repos) {
    for (const r of repos) {
      if (r.stale) continue
      summaries.set(r.path, r.error ? null : {
        branch: r.detached ? `${r.oid ?? 'HEAD'} (detached)` : r.branch ?? 'HEAD',
        changes: r.staged.length + r.changes.length + r.conflicts.length,
        conflicts: r.conflicts.length,
        ahead: r.ahead,
        behind: r.behind
      })
    }
    for (const p of summaries.keys()) if (!found.includes(p)) summaries.delete(p)
    const list = found.map((p) => summaries.get(p)).filter(Boolean)
    const changes = list.reduce((n, s) => n + s.changes, 0)
    const ahead = list.reduce((n, s) => n + s.ahead, 0)
    const behind = list.reduce((n, s) => n + s.behind, 0)
    const sync = ahead || behind ? ` ${behind}↓ ${ahead}↑` : ''
    const text = list.length === 1
      ? `${list[0].branch}${changes ? ` · ${changes}` : ''}${sync}`
      : `${list.length} repos${changes ? ` · ${changes} changes` : ''}${sync}`
    const item = {
      id: 'scm',
      visible: list.length > 0,
      text,
      icon: 'branch',
      tone: list.some((s) => s.conflicts) ? 'warning' : 'neutral',
      tooltip: list.length ? `Git: ${workspace?.name ?? ''}. Click for every repository.` : 'Git Source Control'
    }
    const key = JSON.stringify(item)
    if (key === barKey) return
    barKey = key
    orca.host.call('statusBar.update', item).catch(() => {})
  }

  async function pollStatusBar() {
    if (Date.now() - lastPanelPoll < 50_000) return
    const workspace = await focusedWorkspace().catch(() => null)
    const h = workspace?.path ? hostOf(workspace) : null
    if (!h) return updateStatusBar(workspace, [], [])
    const { scanDepth = 3 } = await readSettings()
    const { found } = await scanRepos(h, workspace.path, Math.max(0, Math.min(8, Number(scanDepth) || 0)))
    const repos = await Promise.all(found.map(async (r) => {
      const { code, stdout } = await gitStatus(h, r)
      return code === 0 ? { path: r, ...parseStatus(stdout) } : { path: r, error: true }
    }))
    updateStatusBar(workspace, found, repos)
  }
  const barTimer = setInterval(() => pollStatusBar().catch((e) => orca.log(`status bar: ${e.message}`)), 60_000)
  barTimer.unref?.()
  setTimeout(() => pollStatusBar().catch(() => {}), 2_000).unref?.()

  // Clicking the status bar item: one line per repository.
  orca.commands?.register('scm.summary', async () => {
    const rows = [...summaries].filter(([, s]) => s)
    if (!rows.length) return 'No Git repositories in the focused folder.'
    return rows.map(([p, s]) => {
      const name = root && p.startsWith(root + host.path.sep) ? p.slice(root.length + 1) : host.path.basename(p)
      const bits = [s.changes ? `${s.changes} changed` : 'clean', s.conflicts ? `${s.conflicts} conflicts` : '', s.behind || s.ahead ? `${s.behind}↓ ${s.ahead}↑` : ''].filter(Boolean)
      return `${name}  ${s.branch}  ${bits.join(', ')}`
    }).join('\n')
  })

  // Mod+Alt+G: mở panel. Host API không có lệnh mở panel nên gọi `orca plugin open` với key của chính plugin.
  orca.commands?.register('scm.openPanel', async () => {
    const list = await runOrcaJson(['plugin', 'list'])
    const mine = (list?.plugins ?? []).filter((p) => /^(local|boyvjpcodon)\.source-control$/.test(p.pluginKey) && p.status === 'running')
    const key = (mine.find((p) => p.isDev) ?? mine[0])?.pluginKey
    if (!key) return 'Source Control: could not find this plugin in `orca plugin list`.'
    await runOrcaJson(['plugin', 'open', key, '--panel', 'scm'])
  })

  // Opt-in (setting "autoFetchMinutes"): fetch repositories that have a remote in the background, at
  // most once per interval each, while the panel polls. The next poll shows the new behind counts.
  const lastFetch = new Map()
  function autoFetch(repos, minutes) {
    if (!(minutes > 0)) return
    const due = Date.now() - Math.max(1, Math.min(1440, minutes)) * 60_000
    for (const r of repos) {
      if (r.stale || r.error || !r.remotes?.length || busy.has(r.path) || (lastFetch.get(r.path) ?? 0) > due) continue
      lastFetch.set(r.path, Date.now())
      busy.add(r.path)
      const args = ['fetch', '--all', '--prune', '--quiet']
      gitIn(r.path, args, { timeoutMs: NET })
        .then((res) => record(r.path, args, res), () => {})
        .finally(() => busy.delete(r.path))
    }
  }

  function checkRepo(repo) {
    if (typeof repo !== 'string' || !knownRepos.has(repo)) throw fail('invalid_params', 'Unknown repository. Press Refresh.')
  }
  function checkPaths(repo, paths) {
    if (paths == null) return []
    if (!Array.isArray(paths) || paths.length > 5000 || !paths.every((p) => safeRelPath(repo, p, host.path))) {
      throw fail('invalid_params', 'Bad file path.')
    }
    return paths
  }
  const plainName = (name) => typeof name === 'string' && name.length > 0 && name.length <= 250 && !name.startsWith('-')
  async function checkNewBranch(repo, name) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid branch name.')
    if ((await gitIn(repo, ['check-ref-format', '--branch', name])).code !== 0) throw fail('invalid_params', `"${name}" is not a valid branch name.`)
    return name
  }
  async function checkNewTag(repo, name) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid tag name.')
    if ((await gitIn(repo, ['check-ref-format', `refs/tags/${name}`])).code !== 0) throw fail('invalid_params', `"${name}" is not a valid tag name.`)
    return name
  }
  // An existing ref under refs/<kind>/; returns the kind that matched.
  async function checkRef(repo, name, kinds) {
    if (!plainName(name)) throw fail('invalid_params', 'Invalid name.')
    for (const kind of kinds) {
      if ((await gitIn(repo, ['show-ref', '--verify', '--quiet', `refs/${kind}/${name}`])).code === 0) return kind
    }
    throw fail('invalid_params', `"${name}" doesn't exist. Press Refresh.`)
  }
  // A commit named by its (short) hash; returns the full hash.
  async function checkCommit(repo, hash) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{4,64}$/i.test(hash)) throw fail('invalid_params', 'Invalid commit.')
    const r = await gitIn(repo, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`])
    if (r.code !== 0) throw fail('invalid_params', `Commit ${hash} doesn't exist. Press Refresh.`)
    return r.stdout.trim()
  }
  async function remotesOf(repo) {
    return (await gitIn(repo, ['remote'])).stdout.split('\n').filter(Boolean)
  }
  async function checkRemote(repo, name) {
    if (!(await remotesOf(repo)).includes(name)) throw fail('invalid_params', `There is no remote "${name}".`)
    return name
  }
  // "origin/feature/x" -> ["origin", "feature/x"]
  async function splitRemoteRef(repo, ref) {
    await checkRef(repo, ref, ['remotes'])
    const remote = (await remotesOf(repo)).sort((a, b) => b.length - a.length).find((r) => ref.startsWith(`${r}/`))
    if (!remote) throw fail('invalid_params', `Can't tell which remote "${ref}" belongs to.`)
    return [remote, ref.slice(remote.length + 1)]
  }
  const stashRef = (i = 0) => {
    if (!Number.isInteger(i) || i < 0 || i > 10_000) throw fail('invalid_params', 'Invalid stash.')
    return `stash@{${i}}`
  }
  const message = (m, max = 20_000) => (typeof m === 'string' && m.trim() && m.length <= max ? m : null)

  async function hasUpstream(repo) {
    return (await gitIn(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).code === 0
  }
  async function defaultRemote(repo) {
    const remotes = await remotesOf(repo)
    if (!remotes.length) throw fail('action_failed', 'This repository has no remote. Add one under Remote › Add Remote.')
    return remotes.includes('origin') ? 'origin' : remotes[0]
  }

  async function trashFiles(repo, files) {
    await host.trash(repo, files)
    output.push({ at: Date.now(), repo, cmd: `move ${files.length} untracked file${files.length === 1 ? '' : 's'} to the trash`, code: 0, text: files.join('\n').slice(0, 4000) })
  }
  const trashCache = new Map() // host -> có thùng rác không
  async function canTrash(h) {
    if (!trashCache.has(h)) trashCache.set(h, await h.canTrash().catch(() => false))
    return trashCache.get(h)
  }

  // Each action gets the panel's params, `run` (logs and throws on failure) and the repo.
  const push = async (p, run, repo, extra = []) =>
    (await hasUpstream(repo)) ? run(['push', ...extra], NET) : run(['push', '-u', await defaultRemote(repo), 'HEAD'], NET)
  const sync = async (p, run, repo) => {
    if (await hasUpstream(repo)) await run(['pull'], NET)
    await push(p, run, repo)
  }

  const ACTIONS = {
    // Changes
    stage: ({ paths }, run, repo) => run(['add', '-A', '--', ...(checkPaths(repo, paths).length ? paths : ['.'])]),
    unstage: ({ paths }, run, repo) => run(['reset', '-q', '--', ...(checkPaths(repo, paths).length ? paths : ['.'])]),
    discard: async ({ paths, untracked, trash = false }, run, repo) => {
      // Tracked files go back to the index; untracked files go to the trash (git.discardUntrackedChangesToTrash)
      // or are deleted. The panel confirms first.
      if (checkPaths(repo, paths).length) await run(['restore', '--worktree', '--', ...paths])
      if (!checkPaths(repo, untracked).length) return
      if (trash) await trashFiles(repo, untracked)
      else await run(['clean', '-f', '-q', '--', ...untracked])
    },
    // Settle merge conflicts by taking one whole side ('ours' = current, 'theirs' = incoming), then stage.
    // When that side deleted the file, the file is removed.
    resolve: async ({ paths, side }, run, repo) => {
      if (side !== 'ours' && side !== 'theirs') throw fail('invalid_params', 'Pick ours or theirs.')
      for (const p of checkPaths(repo, paths)) {
        try {
          await run(['checkout', `--${side}`, '--', p])
          await run(['add', '--', p])
        } catch (e) {
          if (!/does not have (our|their) version/.test(e.message)) throw e
          await run(['rm', '-q', '--', p])
        }
      }
    },
    // One hunk, named by its exact text so a diff that changed since the panel showed it is refused.
    // Unstaged hunks are staged or discarded; staged hunks are unstaged.
    hunk: async ({ path: file, hunk, staged = false, discard = false }, run, repo) => {
      checkPaths(repo, [file])
      if (typeof hunk !== 'string' || !hunk.startsWith('@@')) throw fail('invalid_params', 'Bad hunk.')
      if (staged && discard) throw fail('invalid_params', 'Unstage the hunk before discarding it.')
      const { stdout } = await run(['diff', '--no-color', '--no-ext-diff', ...(staged ? ['--cached'] : []), '--', file])
      const { header, hunks } = splitHunks(stdout)
      if (!hunks.includes(hunk)) throw fail('conflict', 'This change moved on since it was shown. Open the diff again.')
      const args = ['apply', '--whitespace=nowarn', ...(discard ? [] : ['--cached']), ...(staged || discard ? ['-R'] : []), '-']
      await run(args, undefined, header + hunk)
    },
    // Adds one pattern (e.g. "/build/out.log" or "*.log") to the repository's top .gitignore.
    ignore: async ({ pattern }, run, repo) => {
      if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 500 || /[\r\n\0]/.test(pattern) || /^[#!]/.test(pattern)) {
        throw fail('invalid_params', 'Invalid .gitignore pattern.')
      }
      if ((await host.appendLine(host.path.join(repo, '.gitignore'), pattern)) === 'present') return
      output.push({ at: Date.now(), repo, cmd: `append "${pattern}" to .gitignore`, code: 0, text: '' })
    },
    discardAll: async ({ trash = false }, run, repo) => {
      if ((await gitIn(repo, ['diff', '--quiet'])).code === 1) await run(['restore', '--worktree', '--', '.'])
      if (trash) {
        const list = await run(['ls-files', '-z', '--others', '--exclude-standard'])
        const files = list.stdout.split('\0').filter(Boolean)
        if (files.length) await trashFiles(repo, files)
      }
      await run(['clean', '-f', '-d', '-q']) // nested repositories are kept (no -ff); after trash only empty folders are left
    },

    // Commit
    commit: async ({ message: m, all = false, amend = false, then }, run, repo) => {
      const msg = message(m)
      if (!msg && !amend && (await repoState(repo)) !== 'merge') throw fail('invalid_params', 'Write a commit message first.')
      if (all) await run(['add', '-A'])
      await run(['commit', ...(amend ? ['--amend'] : []), ...(msg ? ['-m', msg] : ['--no-edit'])], NET)
      if (then === 'push') await push({}, run, repo)
      else if (then === 'sync') await sync({}, run, repo)
    },
    undoCommit: (p, run) => run(['reset', '--soft', 'HEAD~1']),

    // Pull, push, fetch
    pull: (p, run) => run(['pull'], NET),
    pullRebase: (p, run) => run(['pull', '--rebase'], NET),
    pullFrom: async ({ ref }, run, repo) => run(['pull', ...(await splitRemoteRef(repo, ref))], NET),
    push: (p, run, repo) => push(p, run, repo),
    pushForce: (p, run, repo) => push(p, run, repo, ['--force-with-lease']),
    pushTo: async ({ remote }, run, repo) => {
      await checkRemote(repo, remote)
      return run(['push', ...((await hasUpstream(repo)) ? [] : ['-u']), remote, 'HEAD'], NET)
    },
    publish: async ({ remote }, run, repo) => run(['push', '-u', await checkRemote(repo, remote ?? (await defaultRemote(repo))), 'HEAD'], NET),
    sync,
    fetch: (p, run) => run(['fetch'], NET),
    fetchPrune: (p, run) => run(['fetch', '--prune'], NET),
    fetchAll: (p, run) => run(['fetch', '--all', '--prune'], NET),

    // Branches
    switch: async ({ branch }, run, repo) => {
      const kind = await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      // A remote branch gets a local tracking branch; a tag is checked out detached.
      return run(kind === 'heads' ? ['switch', branch] : kind === 'remotes' ? ['switch', '--track', branch] : ['switch', '--detach', branch])
    },
    createBranch: async ({ branch, base }, run, repo) => {
      await checkNewBranch(repo, branch)
      // The base is a branch or tag, or else a commit hash.
      let from = base
      if (base != null) {
        try {
          await checkRef(repo, base, ['heads', 'remotes', 'tags'])
        } catch (e) {
          if (!/^[0-9a-f]{4,64}$/i.test(base)) throw e
          from = await checkCommit(repo, base)
        }
      }
      return run(['switch', '-c', branch, ...(from != null ? [from] : [])])
    },
    renameBranch: async ({ branch }, run, repo) => run(['branch', '-m', await checkNewBranch(repo, branch)]),
    deleteBranch: async ({ branch, force = false }, run, repo) => {
      await checkRef(repo, branch, ['heads'])
      return run(['branch', force ? '-D' : '-d', branch])
    },
    deleteRemoteBranch: async ({ branch }, run, repo) => {
      const [remote, name] = await splitRemoteRef(repo, branch)
      return run(['push', remote, '--delete', name], NET)
    },
    merge: async ({ branch }, run, repo) => {
      await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      return run(['merge', '--no-edit', branch], NET)
    },
    mergeAbort: (p, run) => run(['merge', '--abort']),

    // Commits from the history list
    cherryPick: async ({ hash }, run, repo) => run(['cherry-pick', await checkCommit(repo, hash)]),
    cherryPickContinue: (p, run) => run(['cherry-pick', '--continue']),
    cherryPickAbort: (p, run) => run(['cherry-pick', '--abort']),
    revertCommit: async ({ hash }, run, repo) => run(['revert', '--no-edit', await checkCommit(repo, hash)]),
    revertContinue: (p, run) => run(['revert', '--continue']),
    revertAbort: (p, run) => run(['revert', '--abort']),
    checkoutCommit: async ({ hash }, run, repo) => run(['switch', '--detach', await checkCommit(repo, hash)]),
    // Soft keeps the undone commits' changes staged, mixed keeps them unstaged. No hard reset.
    resetTo: async ({ hash, mode }, run, repo) => {
      if (mode !== 'soft' && mode !== 'mixed') throw fail('invalid_params', 'Reset mode must be soft or mixed.')
      return run(['reset', '-q', `--${mode}`, await checkCommit(repo, hash)])
    },
    rebase: async ({ branch }, run, repo) => {
      await checkRef(repo, branch, ['heads', 'remotes', 'tags'])
      return run(['rebase', branch], NET)
    },
    rebaseContinue: (p, run) => run(['rebase', '--continue'], NET),
    rebaseAbort: (p, run) => run(['rebase', '--abort']),

    // Remotes
    addRemote: async ({ name, url }, run, repo) => {
      if (typeof name !== 'string' || !NAME_RE.test(name)) throw fail('invalid_params', 'Use letters, digits, ".", "_" or "-" for the remote name.')
      if (!checkUrl(url)) throw fail('invalid_params', 'That is not a URL git can use.')
      if ((await remotesOf(repo)).includes(name)) throw fail('invalid_params', `Remote "${name}" already exists.`)
      return run(['remote', 'add', name, url])
    },
    removeRemote: async ({ name }, run, repo) => run(['remote', 'remove', await checkRemote(repo, name)]),

    // Stash
    stash: ({ mode = 'tracked', message: m }, run) => {
      const flag = { tracked: [], untracked: ['-u'], staged: ['--staged'] }[mode]
      if (!flag) throw fail('invalid_params', 'Unknown stash mode.')
      const msg = message(m, 1000)
      return run(['stash', 'push', ...flag, ...(msg ? ['-m', msg.trim()] : [])])
    },
    stashApply: ({ index }, run) => run(['stash', 'apply', stashRef(index)]),
    stashPop: ({ index }, run) => run(['stash', 'pop', stashRef(index)]),
    stashDrop: ({ index }, run) => run(['stash', 'drop', stashRef(index)]),
    stashClear: (p, run) => run(['stash', 'clear']),

    // Tags
    // `hash`: tag một commit cụ thể (từ Graph); không có thì tag HEAD.
    createTag: async ({ name, message: m, hash }, run, repo) => {
      await checkNewTag(repo, name)
      const msg = message(m, 5000)
      const at = hash != null ? [await checkCommit(repo, hash)] : []
      return run(msg ? ['tag', '-a', name, '-m', msg, ...at] : ['tag', name, ...at])
    },
    deleteTag: async ({ name }, run, repo) => {
      await checkRef(repo, name, ['tags'])
      return run(['tag', '-d', name])
    },
    deleteRemoteTag: async ({ remote, name }, run, repo) => {
      await checkRemote(repo, remote)
      await checkNewTag(repo, name)
      return run(['push', remote, '--delete', `refs/tags/${name}`], NET)
    },
    pushTags: async ({ remote }, run, repo) => run(['push', await checkRemote(repo, remote ?? (await defaultRemote(repo))), '--tags'], NET)
  }

  orca.panels.handle('scm.diff', async ({ repo, path: file, staged = false, untracked = false } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    const args = untracked
      ? ['diff', '--no-color', '--no-index', '--', !host.alias && process.platform === 'win32' ? 'NUL' : '/dev/null', file]
      : ['diff', '--no-color', '--no-ext-diff', ...(staged ? ['--cached'] : []), '--', file]
    const { code, stdout, stderr } = await gitIn(repo, args)
    if (code > 1) throw fail('action_failed', stderr.trim() || `git diff exited with ${code}`)
    return { text: stdout.length > MAX_DIFF ? stdout.slice(0, MAX_DIFF) + '\n… (diff truncated)' : stdout }
  })

  // Opens a changed file in an Orca editor tab (needs workspace:write); paths are workspace-relative.
  orca.panels.handle('scm.open', async ({ repo, path: file } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    if (!workspaceId) throw fail('unavailable', 'Orca cannot tell which workspace this folder is.')
    const P = host.path
    const rel = P.relative(root, P.join(repo, file))
    if (!rel || rel.startsWith('..') || P.isAbsolute(rel)) throw fail('invalid_params', 'Bad file path.')
    return orca.host.call('editor.open', { workspaceId, path: rel.split(P.sep).join('/') })
  })

  // Diff của Changes / Staged bằng chính diff editor của Orca (`orca file diff`, như Source Control gốc của Orca).
  // Orca chưa có lệnh cho branch diff hay diff của một commit, nên Committed và Graph vẫn dùng tab `.scmdiff` bên dưới.
  // Trả { opened: false } khi CLI không mở được (vd. host không hỗ trợ) để panel quay về tab `.scmdiff`.
  orca.panels.handle('scm.openNativeDiff', async ({ repo, path: file, staged = false } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    const worktree = typeof workspaceId === 'string' && workspaceId.includes(':') ? workspaceId : root && `path:${root}`
    if (!worktree) return { opened: false }
    const res = await runOrcaFile(['file', 'diff', host.path.join(repo, file), ...(staged ? ['--staged'] : []), '--worktree', worktree, '--focus'])
    return { opened: !!res?.opened }
  })

  // Diff 2 cột trong tab (custom editor `editor/diff.html`, file `*.scmdiff`: JSON nhãn + unified diff đủ ngữ cảnh).
  // Như VS Code bấm vào file là mở diff editor. Loại diff:
  //   mặc định = Index ↔ Working Tree; `staged` = HEAD ↔ Index; `untracked` = chỉ bản working tree;
  //   `hash` = parent đầu ↔ commit (Graph); `from`/`to` = merge base của from với to ↔ to (Committed, Incoming/Outgoing).
  // File ghi vào `<gitdir>/scm-diff/`; nếu git dir nằm ngoài workspace (linked worktree, repo bao ngoài) thì ghi vào
  // `<workspace>/.scm-diff/` kèm `.gitignore` chứa `*`, để git và Changes không thấy nó.
  async function diffTabPath(repo, name) {
    const P = host.path
    const gitDir = await gitIn(repo, ['rev-parse', '--absolute-git-dir'])
    let dir = gitDir.code === 0 ? P.join(gitDir.stdout.trim(), 'scm-diff') : null
    const rel = dir && P.relative(root, dir)
    if (!dir || !rel || rel.startsWith('..') || P.isAbsolute(rel)) {
      dir = P.join(root, '.scm-diff')
      await host.writeFile(P.join(dir, '.gitignore'), '*\n')
    }
    return P.join(dir, name)
  }
  async function resolveRev(repo, x) {
    if (x === 'HEAD') return 'HEAD'
    if (typeof x === 'string' && /^[0-9a-f]{4,64}$/i.test(x)) return checkCommit(repo, x)
    const name = String(x).replace(/^refs\/(heads|remotes|tags)\//, '')
    return `refs/${await checkRef(repo, name, ['heads', 'remotes', 'tags'])}/${name}`
  }
  const short = (rev) => (/^[0-9a-f]{40,64}$/.test(rev) ? rev.slice(0, 7) : rev.replace(/^refs\/(heads|remotes|tags)\//, ''))
  orca.panels.handle('scm.openDiffTab', async ({ repo, path: file, orig, staged = false, untracked = false, hash, from, to } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    if (orig != null) checkPaths(repo, [orig])
    if (!workspaceId) throw fail('unavailable', 'Orca cannot tell which workspace this folder is.')
    const P = host.path
    const name = P.basename(file)
    const paths = orig != null && orig !== file ? [orig, file] : [file]
    const big = ['--no-color', '--no-ext-diff', '-M', '-U1000000']
    let args, doc, kind
    if (hash != null) {
      const full = await checkCommit(repo, hash)
      const parent = (await gitIn(repo, ['rev-parse', '-q', '--verify', `${full}^`])).stdout.trim()
      args = ['diff-tree', '--no-commit-id', '--root', '-r', '-p', '-m', '--first-parent', ...big, full, '--', ...paths]
      doc = { title: `${name} (${full.slice(0, 7)})`, left: parent ? `${name} (${parent.slice(0, 7)})` : '', right: `${name} (${full.slice(0, 7)})` }
      kind = `commit-${full.slice(0, 12)}`
    } else if (from != null && to != null) {
      const [a, b] = [await resolveRev(repo, from), await resolveRev(repo, to)]
      args = ['diff', ...big, `${a}...${b}`, '--', ...paths]
      doc = { title: `${name} (${short(a)} ↔ ${short(b)})`, left: `${name} (${short(a)})`, right: `${name} (${short(b)})` }
      kind = `range-${short(a).replace(/[^A-Za-z0-9._-]/g, '_')}-${short(b).replace(/[^A-Za-z0-9._-]/g, '_')}`
    } else if (untracked) {
      args = ['diff', '--no-color', '--no-index', '-U1000000', '--', '/dev/null', file]
      doc = { title: `${name} (Untracked)`, left: '', right: `${name} (Untracked)` }
      kind = 'untracked'
    } else if (staged) {
      args = ['diff', '--cached', ...big, '--', ...paths]
      doc = { title: `${name} (Index)`, left: `${name} (HEAD)`, right: `${name} (Index)` }
      kind = 'index'
    } else {
      args = ['diff', ...big, '--', file]
      doc = { title: `${name} (Working Tree)`, left: `${name} (Index)`, right: `${name} (Working Tree)` }
      kind = 'worktree'
    }
    const target = await diffTabPath(repo, `${kind}-${file.replace(/[/\\]/g, '__')}.scmdiff`)
    // Ảnh: git chỉ báo "Binary files differ", nên gửi bytes hai phiên bản để editor hiện ảnh trước/sau.
    const mime = imageMime(file)
    if (mime) {
      const old = orig ?? file
      const show = async (spec) => {
        const r = await gitIn(repo, ['show', spec], { binary: true, maxOutput: MAX_IMAGE })
        return r.code === 0 && !r.truncated ? r.stdout : null
      }
      const disk = () => host.readFileBuffer(P.join(repo, file), MAX_IMAGE)
      let left = null
      let right = null
      if (hash != null) {
        const full = await checkCommit(repo, hash)
        const parent = (await gitIn(repo, ['rev-parse', '-q', '--verify', `${full}^`])).stdout.trim()
        ;[left, right] = await Promise.all([parent ? show(`${parent}:${old}`) : null, show(`${full}:${file}`)])
      } else if (from != null && to != null) {
        const b = await resolveRev(repo, to)
        const mb = (await gitIn(repo, ['merge-base', await resolveRev(repo, from), b])).stdout.trim()
        ;[left, right] = await Promise.all([mb ? show(`${mb}:${old}`) : null, show(`${b}:${file}`)])
      } else if (untracked) right = await disk()
      else if (staged) [left, right] = await Promise.all([show(`HEAD:${old}`), show(`:${file}`)])
      else [left, right] = await Promise.all([show(`:${file}`), disk()])
      const enc = (buf) => (buf ? { data: buf.toString('base64'), size: buf.length } : null)
      await host.writeFile(target, JSON.stringify({ ...doc, path: file, image: { mime, left: enc(left), right: enc(right) } }))
      return orca.host.call('editor.open', { workspaceId, path: P.relative(root, target).split(P.sep).join('/') })
    }
    const { code, stdout, stderr, truncated } = await gitIn(repo, args, { maxOutput: 4 * 1024 * 1024 })
    if (code > 1) throw fail('action_failed', stderr.trim() || `git ${args[0]} exited with ${code}`)
    if (truncated) throw fail('too_large', 'This diff is too large to show in a tab.')
    await host.writeFile(target, JSON.stringify({ ...doc, path: file, diff: stdout }))
    return orca.host.call('editor.open', { workspaceId, path: P.relative(root, target).split(P.sep).join('/') })
  })

  // The branch's last commits, or with `path` that file's history (following renames).
  orca.panels.handle('scm.log', async ({ repo, limit = 50, path: file } = {}) => {
    checkRepo(repo)
    if (file != null) checkPaths(repo, [file])
    const n = Math.max(1, Math.min(500, Number(limit) || 50))
    const { code, stdout } = await gitIn(repo, ['log', `-n${n}`, `--format=%h${SEP}%s${SEP}%an${SEP}%ar${SEP}%D`, ...(file != null ? ['--follow', '--', file] : [])])
    return { commits: code === 0 ? parseLog(stdout) : [] } // no commits yet -> empty
  })

  // One commit: its message and changed files, or with `path` that file's diff in it (against the
  // first parent, so merges show what they brought in).
  // `full: true`: cả patch của commit (Open Changes của Graph).
  orca.panels.handle('scm.show', async ({ repo, hash, path: file, full: whole = false } = {}) => {
    checkRepo(repo)
    const full = await checkCommit(repo, hash)
    const tree = ['diff-tree', '--no-commit-id', '--root', '-r', '-M', '-m', '--first-parent', '--no-color', '--no-ext-diff']
    if (file != null || whole) {
      if (file != null) checkPaths(repo, [file])
      const { stdout } = await gitIn(repo, [...tree, '-p', full, '--', ...(file != null ? [file] : [])])
      return { text: stdout.length > MAX_DIFF ? stdout.slice(0, MAX_DIFF) + '\n… (diff truncated)' : stdout }
    }
    const [meta, files] = await Promise.all([
      gitIn(repo, ['show', '-s', `--format=%H${SEP}%an${SEP}%ae${SEP}%ad${SEP}%B`, '--date=format:%Y-%m-%d %H:%M', full]),
      gitIn(repo, [...tree, '--name-status', '-z', full])
    ])
    const [, author, email, date, body] = meta.stdout.split(SEP)
    return { hash: full, author, email, date, message: (body || '').trim(), files: parseNameStatus(files.stdout) }
  })

  // Who last changed each line of the file as it is on disk (uncommitted lines have an all-zero hash).
  orca.panels.handle('scm.blame', async ({ repo, path: file } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    const { code, stdout, stderr } = await gitIn(repo, ['blame', '--line-porcelain', '--', file], { maxOutput: 8_000_000 })
    if (code !== 0) throw fail('action_failed', stderr.trim().split('\n').slice(-2).join('\n') || 'git blame failed')
    const lines = parseBlame(stdout)
    return { lines: lines.slice(0, 5000), truncated: lines.length > 5000 }
  })

  // ---------- Graph ----------
  // Ref hiện tại / upstream / base như historyProvider.ts của VS Code (HP:94-225).
  async function graphRefs(repo) {
    const [list, head, upstream] = await Promise.all([
      gitIn(repo, ['for-each-ref', `--format=%(refname)${SEP}%(objectname)${SEP}%(*objectname)`, 'refs/heads', 'refs/remotes', 'refs/tags']),
      gitIn(repo, ['symbolic-ref', '-q', 'HEAD']),
      gitIn(repo, ['rev-parse', '--symbolic-full-name', '@{u}'])
    ])
    const all = list.code === 0 ? parseRefList(list.stdout) : []
    const byId = new Map(all.map((r) => [r.id, r]))
    let current = null
    if (head.code === 0) {
      const id = head.stdout.trim()
      current = byId.get(id) ? { ...byId.get(id), icon: 'target' } : null // nhánh chưa có commit: không có ref
    } else {
      const sha = (await gitIn(repo, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim()
      if (sha) {
        const tag = all.find((r) => r.category === 'tags' && r.revision === sha)
        current = tag ? { ...tag, icon: 'target' } : { id: sha, name: sha.slice(0, 8), revision: sha, category: 'commit', icon: 'target' }
      }
    }
    const remote = current?.category === 'branches' && upstream.code === 0 ? byId.get(upstream.stdout.trim()) ?? null : null
    // Base của Graph dùng chung với pane Committed (kể cả main/master local khi repo không có remote); bỏ nếu trùng upstream.
    const baseRef = current?.category === 'branches' ? (await committedBase(repo, current.name)).ref : null
    const base = baseRef && baseRef !== remote?.id ? byId.get(baseRef) ?? null : null
    const twinId = base ? await refTwin(repo, base.id, (id) => byId.has(id)) : null
    return { all, current, remote, base, baseTwin: twinId && twinId !== remote?.id ? byId.get(twinId) : null }
  }
  // Bản "cùng tên ở phía bên kia" của base: local main → upstream (hoặc <remote mặc định>/main); origin/main → main local.
  // `exists(id)`: ref đó có thật không. Trả về id hoặc null.
  async function refTwin(repo, id, exists) {
    if (id.startsWith('refs/remotes/')) {
      const rest = id.slice('refs/remotes/'.length)
      const local = `refs/heads/${rest.slice(rest.indexOf('/') + 1)}`
      return exists(local) ? local : null
    }
    const up = await gitCached(repo, ['for-each-ref', '--format=%(upstream)', id])
    if (up.code === 0 && exists(up.stdout.trim())) return up.stdout.trim()
    const remotes = (await gitCached(repo, ['remote'])).stdout.split('\n').filter(Boolean)
    const def = remotes.includes('origin') ? 'origin' : remotes[0]
    const twin = def ? `refs/remotes/${def}/${id.slice('refs/heads/'.length)}` : null
    return twin && exists(twin) ? twin : null
  }
  // Một trang Graph: đúng lệnh `git log` của VS Code (GIT:1540-1610), 50 commit/trang, ref đi qua stdin.
  // `filter`: 'auto' | 'all' | [refId]. Panel tự tính layout trên mọi commit đã tải.
  orca.panels.handle('scm.graph', (params) => graphPage(params))
  async function graphPage({ repo, filter = 'auto', skip = 0, limit = 50 } = {}) {
    checkRepo(repo)
    const { all, current, remote, base, baseTwin } = await graphRefs(repo)
    // Danh sách ref được chọn: ref nào không còn thì bỏ; không còn ref nào thì về 'auto' (VP:1627-1668).
    let refs = []
    let mode = filter === 'all' ? 'all' : 'auto'
    if (Array.isArray(filter)) {
      refs = [current, ...all].filter((r, i, arr) => r && filter.includes(r.id) && arr.findIndex((x) => x?.id === r.id) === i)
      if (refs.length) mode = 'list'
    }
    if (mode === 'all') refs = all
    if (mode === 'auto') refs = [current, remote, base, baseTwin].filter(Boolean)
    const n = Math.max(1, Math.min(1000, Number(limit) || 50))
    const from = Math.max(0, Number(skip) || 0)
    const revisions = [...new Set(refs.map((r) => r.revision))]
    // log và merge-base không phụ thuộc nhau: chạy cùng lúc.
    const [r, mb] = await Promise.all([
      current && revisions.length
        ? gitIn(repo, ['-c', 'i18n.logOutputEncoding=UTF-8', 'log', `--format=${GRAPH_LOG_FORMAT}`, '-z', '--shortstat',
          '--diff-merges=first-parent', `-n${n}`, ...(from ? [`--skip=${from}`] : []), '--topo-order', '--decorate=full', '--stdin'],
        { input: revisions.join('\n') + '\n' })
        : null,
      current && remote ? gitIn(repo, ['merge-base', current.revision, remote.revision]) : null
    ])
    const items = r?.code === 0 ? parseGraphLog(r.stdout) : []
    const mergeBase = mb?.code === 0 ? mb.stdout.trim() : null
    const res = { items, current, remote, base, baseTwin, filter: mode === 'list' ? refs.map((r) => r.id) : mode, filterRefs: refs.map((r) => r.id), mergeBase, ...(from ? {} : { allRefs: all }) }
    if (!from) remember(lastGraph, repo, res)
    return res
  }

  // Diff giữa hai commit/ref (Open Changes của Incoming/Outgoing, Compare with…): danh sách file + diff có giới hạn.
  // `path`: chỉ diff của file đó; `namesOnly`: chỉ danh sách file.
  orca.panels.handle('scm.compare', async ({ repo, from, to, path: file, namesOnly = false } = {}) => {
    checkRepo(repo)
    const [a, b] = [await resolveRev(repo, from), await resolveRev(repo, to)]
    if (file != null) checkPaths(repo, [file])
    const only = file != null ? [file] : []
    const [files, diff] = await Promise.all([
      gitIn(repo, ['diff', '--name-status', '-z', '-M', `${a}...${b}`, '--', ...only]),
      namesOnly ? { stdout: '' } : gitIn(repo, ['diff', '--no-color', '--no-ext-diff', '-M', `${a}...${b}`, '--', ...only])
    ])
    if (files.code !== 0) throw fail('action_failed', files.stderr.trim() || 'git diff failed')
    return { files: parseNameStatus(files.stdout), text: diff.stdout.length > MAX_DIFF ? diff.stdout.slice(0, MAX_DIFF) + '\n… (diff truncated)' : diff.stdout }
  })

  // Nội dung một file tại một ref (Open File (HEAD)), có giới hạn.
  orca.panels.handle('scm.fileAt', async ({ repo, path: file, ref = 'HEAD' } = {}) => {
    checkRepo(repo)
    checkPaths(repo, [file])
    if (ref !== 'HEAD') await checkCommit(repo, ref)
    const r = await gitIn(repo, ['show', `${ref}:${file}`])
    if (r.code !== 0) throw fail('action_failed', r.stderr.trim() || `${file} is not in ${ref}.`)
    return { text: r.stdout.length > MAX_DIFF ? r.stdout.slice(0, MAX_DIFF) + '\n… (truncated)' : r.stdout }
  })

  // File nào trong `paths` còn conflict marker (<<<<<<< / >>>>>>> đầu dòng), để hỏi trước khi stage (CMD:1570-1585).
  orca.panels.handle('scm.conflictMarkers', async ({ repo, paths } = {}) => {
    checkRepo(repo)
    if (!checkPaths(repo, paths).length) return { paths: [] }
    const r = await gitIn(repo, ['grep', '--no-index', '-l', '-E', '^(<{7}|>{7})( |$)', '--', ...paths])
    return { paths: r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [] }
  })

  // Icon theme đang bật trong Orca (icons.mjs): bảng map trước, SVG theo từng lô panel cần.
  orca.panels.handle('scm.iconTheme', async () => {
    const theme = await iconTheme.current()
    return theme ? { id: theme.id, map: theme.map } : { id: null, map: null }
  })
  orca.panels.handle('scm.icons', async ({ paths } = {}) => ({ icons: await iconTheme.icons(paths) }))

  orca.panels.handle('scm.tags', async ({ repo } = {}) => {
    checkRepo(repo)
    const { code, stdout } = await gitIn(repo, ['tag', '--sort=-creatordate', '--format=%(refname:short)'])
    return { tags: code === 0 ? stdout.split('\n').filter(Boolean).slice(0, 500) : [] }
  })

  orca.panels.handle('scm.output', async () => ({ entries: output.slice(-100) }))

  orca.panels.handle('scm.run', async (params = {}) => {
    const { repo, action } = params
    checkRepo(repo)
    const fn = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null
    if (!fn) throw fail('invalid_params', `Unknown action "${action}"`)
    if (busy.has(repo)) throw fail('conflict', 'Another Git command is still running in this repository.')
    busy.add(repo)
    const run = async (args, timeoutMs, input) => {
      const r = await gitIn(repo, args, { timeoutMs, input })
      record(repo, args, r)
      if (r.code !== 0) throw fail('action_failed', (r.stderr || r.stdout).trim().split('\n').slice(-4).join('\n') || `git ${args[0]} failed (${r.code})`)
      return r
    }
    try {
      await fn(params, run, repo)
      orca.log(`git ${action} in ${repo}: ok`)
      return { ok: true }
    } finally {
      busy.delete(repo)
    }
  })

  // Clone into the focused folder; the next scan picks the new repository up.
  orca.panels.handle('scm.clone', async ({ url, dir } = {}) => {
    if (!root) throw fail('invalid_params', 'Open a folder on this computer first.')
    if (!checkUrl(url)) throw fail('invalid_params', 'That is not a URL git can use.')
    const name = dir || cloneDirName(url)
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw fail('invalid_params', 'Use letters, digits, ".", "_" or "-" for the folder name.')
    if ((await host.existsMany([host.path.join(root, name)]))[0]) throw fail('invalid_params', `${name} already exists in this folder.`)
    if (busy.has('clone')) throw fail('conflict', 'A clone is already running.')
    busy.add('clone')
    try {
      const args = ['-c', 'protocol.ext.allow=never', 'clone', '--', url, name]
      const r = await gitIn(root, args, { timeoutMs: CLONE })
      record(root, args, r)
      if (r.code !== 0) throw fail('action_failed', r.stderr.trim().split('\n').slice(-4).join('\n') || 'git clone failed')
      scans.clear()
      return { ok: true, path: host.path.join(root, name) }
    } finally {
      busy.delete('clone')
    }
  })

  return { dispose: () => clearInterval(barTimer) }
}
