// node --test worker/*.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import activate, { git, parseLineCounts, parseNumstat } from './main.mjs'

test('parseNumstat and parseLineCounts', () => {
  const counts = parseNumstat('-\t-\tb.bin\x002\t1\tf.txt\x000\t0\t\x00old.txt\x00new.txt\x00')
  assert.equal(counts.get('b.bin'), null)
  assert.deepEqual(counts.get('f.txt'), { add: 2, del: 1 })
  assert.deepEqual(counts.get('new.txt'), { add: 0, del: 0 })
  assert.deepEqual([...parseLineCounts('u t.txt\x002\nnonl.txt\x001\n')], [['u t.txt', 2], ['nonl.txt', 1]])
})

function mount(root) {
  const handlers = {}
  const opened = []
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method, params) {
        if (method === 'editor.open') { opened.push(params.path); return { opened: true } }
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'ws', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'ws', path: root, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: { scanDepth: 0 } }
      }
    }
  }, { iconTheme: { current: async () => null, icons: async () => ({}) } })
  return { handlers, opened }
}

test('Committed group, line counts and diff tabs (also in a linked worktree)', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-committed-')))
  const repo = path.join(root, 'repo')
  await git(root, ['init', '-q', '-b', 'main', repo])
  await git(repo, ['config', 'user.email', 't@example.com'])
  await git(repo, ['config', 'user.name', 'T'])
  await writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-qm', 'base'])

  // Trên chính nhánh base thì không có nhóm Committed.
  let { handlers, opened } = mount(repo)
  let st = (await handlers['scm.status']({})).repos[0]
  assert.equal(st.committed, null)
  assert.equal(st.primary, true) // worktree chính

  await git(repo, ['switch', '-q', '-c', 'feature'])
  await writeFile(path.join(repo, 'a.txt'), 'one\nTWO\nthree\n')
  await writeFile(path.join(repo, 'b.txt'), 'b\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-qm', 'feature work'])
  await writeFile(path.join(repo, 'a.txt'), 'one\nTWO\nthree\nfour\n')
  await writeFile(path.join(repo, 'new.txt'), 'n1\nn2\nn3\n')

  ;({ handlers, opened } = mount(repo))
  st = (await handlers['scm.status']({})).repos[0]
  assert.equal(st.committed.base, 'main') // không có remote: rơi về main local
  assert.deepEqual(st.committed.files.map((f) => [f.path, f.status, f.add, f.del]), [['a.txt', 'M', 2, 1], ['b.txt', 'A', 1, 0]])
  assert.deepEqual(st.changes.map((f) => [f.path, f.add, f.del]), [['a.txt', 1, 0], ['new.txt', 3, 0]])

  // Worker giữ status và trang Graph đầu cho panel vừa mở lại (Orca đóng trang panel khi ẩn).
  const page = await handlers['scm.graph']({ repo })
  assert.equal(page.base?.name, 'main') // Auto của Graph = nhánh hiện tại + cùng base với Committed
  assert.deepEqual(page.filterRefs, [page.current.id, page.base.id])
  const cached = await handlers['scm.cached']({})
  assert.deepEqual(cached.status.repos[0].changes, st.changes)
  assert.equal(cached.graph.repo, repo)
  assert.equal(cached.graph.res.items[0].subject, 'feature work')

  // Diff tab: Committed (main...HEAD) và một commit cụ thể.
  await handlers['scm.openDiffTab']({ repo, path: 'a.txt', from: 'refs/heads/main', to: 'HEAD' })
  assert.equal(opened.at(-1), '.git/scm-diff/range-main-HEAD-a.txt.scmdiff')
  const range = JSON.parse(await readFile(path.join(repo, opened.at(-1)), 'utf8'))
  assert.equal(range.left, 'a.txt (main)')
  assert.match(range.diff, /^\+three$/m)
  const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()
  await handlers['scm.openDiffTab']({ repo, path: 'b.txt', hash: head })
  const commit = JSON.parse(await readFile(path.join(repo, opened.at(-1)), 'utf8'))
  assert.equal(commit.right, `b.txt (${head.slice(0, 7)})`)
  assert.match(commit.diff, /^\+b$/m)

  // Ảnh: gửi bytes hai phiên bản thay cho "Binary files differ".
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255])
  await writeFile(path.join(repo, 'logo.png'), png)
  await git(repo, ['add', 'logo.png'])
  await git(repo, ['commit', '-qm', 'logo'])
  await handlers['scm.openDiffTab']({ repo, path: 'logo.png', from: 'refs/heads/main', to: 'HEAD' })
  const img = JSON.parse(await readFile(path.join(repo, opened.at(-1)), 'utf8')).image
  assert.equal(img.mime, 'image/png')
  assert.equal(img.left, null) // chưa có ở merge base
  assert.deepEqual(Buffer.from(img.right.data, 'base64'), png)
  await writeFile(path.join(repo, 'logo.png'), Buffer.from([0x89, 0x50, 9]))
  await handlers['scm.openDiffTab']({ repo, path: 'logo.png' }) // Index ↔ Working Tree
  const wtImg = JSON.parse(await readFile(path.join(repo, opened.at(-1)), 'utf8')).image
  assert.deepEqual(Buffer.from(wtImg.left.data, 'base64'), png)
  assert.deepEqual([...Buffer.from(wtImg.right.data, 'base64')], [0x89, 0x50, 9])
  await git(repo, ['checkout', '--', 'logo.png'])

  // Linked worktree: git dir nằm ngoài workspace, nên file diff vào <workspace>/.scm-diff/ và git không thấy nó.
  const { family } = (await handlers['scm.status']({})).repos[0]
  assert.equal(family, `|${path.join(repo, '.git')}`)
  const wt = path.join(root, 'wt')
  await git(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', wt])
  await writeFile(path.join(wt, 'a.txt'), 'changed\n')
  ;({ handlers, opened } = mount(wt))
  assert.deepEqual(await handlers['scm.cached']({}), { status: null, family }) // chưa có status: báo sớm cùng repo
  st = (await handlers['scm.status']({})).repos[0]
  assert.equal(st.primary, false) // linked worktree
  assert.equal(st.family, family) // cùng repo với worktree chính: panel dùng chung Graph
  await handlers['scm.openDiffTab']({ repo: wt, path: 'a.txt' })
  assert.equal(opened.at(-1), '.scm-diff/worktree-a.txt.scmdiff')
  assert.match(JSON.parse(await readFile(path.join(wt, opened.at(-1)), 'utf8')).diff, /^\+changed$/m)
  st = (await handlers['scm.status']({})).repos[0]
  assert.deepEqual(st.changes.map((f) => f.path), ['a.txt']) // .scm-diff không hiện trong Changes
})

test('Changes and Staged open in Orca\'s own diff editor through `orca file diff`', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-native-')))
  await git(root, ['init', '-q', '-b', 'main'])
  await writeFile(path.join(root, 'a.txt'), 'a\n')
  const calls = []
  let answer = { opened: true }
  const handlers = {}
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'identity:wt2:local:x', displayName: 'ws', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'identity:wt2:local:x', kind: 'worktree', name: 'ws', path: root, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: { scanDepth: 0 } }
      }
    }
  }, { iconTheme: { current: async () => null, icons: async () => ({}) }, runOrcaFile: async (args) => { calls.push(args); return answer } })
  await handlers['scm.status']({})
  assert.deepEqual(await handlers['scm.openNativeDiff']({ repo: root, path: 'a.txt', staged: true }), { opened: true })
  assert.deepEqual(calls.at(-1), ['file', 'diff', path.join(root, 'a.txt'), '--staged', '--worktree', 'identity:wt2:local:x', '--focus'])
  answer = null // CLI không mở được: panel sẽ quay về tab .scmdiff
  assert.deepEqual(await handlers['scm.openNativeDiff']({ repo: root, path: 'a.txt' }), { opened: false })
  await assert.rejects(handlers['scm.openNativeDiff']({ repo: root, path: '../x' }), /Bad file path/)
})

test('Committed picks the nearer fork point of main and origin/main', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-twin-')))
  const [bare, prim, other, wt] = ['remote.git', 'primary', 'other', 'wt'].map((n) => path.join(root, n))
  const setup = async (dir) => { await git(dir, ['config', 'user.email', 't@example.com']); await git(dir, ['config', 'user.name', 'T']) }
  const commit = async (dir, name) => { await writeFile(path.join(dir, name), name); await git(dir, ['add', name]); await git(dir, ['commit', '-qm', name]) }
  await git(root, ['init', '-q', '--bare', '-b', 'main', bare])
  await git(root, ['clone', '-q', bare, prim])
  await setup(prim)
  await commit(prim, 'c1')
  await git(prim, ['push', '-q', '-u', 'origin', 'main'])
  await git(root, ['clone', '-q', bare, other])
  await setup(other)
  const files = async () => {
    const { handlers } = mount(wt)
    return (await handlers['scm.status']({})).repos[0].committed
  }

  // main local đi trước origin/main (commit chưa push), nhánh checkout từ main local: chỉ file của nhánh.
  await commit(prim, 'local-only')
  await git(prim, ['worktree', 'add', '-q', '-b', 'feat', wt, (await git(prim, ['rev-parse', 'main'])).stdout.trim()])
  await commit(wt, 'mine')
  let committed = await files()
  assert.equal(committed.base, 'main')
  assert.deepEqual(committed.files.map((f) => f.path), ['mine'])

  // main local tụt sau origin/main (PR khác đã merge, chưa pull), nhánh rebase lên origin/main: không lẫn file của PR khác.
  await git(prim, ['push', '-q', 'origin', 'main'])
  await git(other, ['pull', '-q', '--ff-only'])
  await commit(other, 'theirs')
  await git(other, ['push', '-q'])
  await git(prim, ['fetch', '-q'])
  await git(wt, ['rebase', '-q', 'origin/main'])
  committed = await files()
  assert.equal(committed.base, 'origin/main')
  assert.deepEqual(committed.files.map((f) => f.path), ['mine'])
})
