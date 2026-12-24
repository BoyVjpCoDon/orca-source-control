// node --test worker/*.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import activate, { git, parseGraphLog, GRAPH_LOG_FORMAT } from './main.mjs'

test('parseGraphLog reads fields, refs and shortstat', () => {
  const sha = (c) => c.repeat(40)
  const out = [
    `${sha('a')}\nAnn\nann@x\n100\n101\n${sha('b')}\nHEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1, refs/remotes/origin/HEAD\nSubject a\n\nBody line\n`,
    `\n 2 files changed, 3 insertions(+), 1 deletion(-)\n${sha('b')}\nBob\nbob@x\n50\n51\n\n\nRoot\n`,
    ''
  ].join('\0')
  const items = parseGraphLog(out)
  assert.equal(items.length, 2)
  assert.deepEqual(items[0].parentIds, [sha('b')])
  assert.equal(items[0].subject, 'Subject a')
  assert.equal(items[0].message, 'Subject a\n\nBody line')
  assert.equal(items[0].displayId, 'aaaaaaa')
  assert.equal(items[0].timestamp, 100_000)
  assert.deepEqual(items[0].statistics, { files: 2, insertions: 3, deletions: 1 })
  assert.deepEqual(items[0].references.map((r) => [r.id, r.icon]), [
    ['refs/heads/main', 'target'], ['refs/remotes/origin/main', 'cloud'], ['refs/tags/v1', 'tag']
  ])
  assert.deepEqual(items[1].parentIds, [])
  assert.equal(items[1].statistics, undefined)
})

test('scm.graph pages commits and resolves current, upstream and merge base', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-graph-')))
  const remote = path.join(root, 'remote.git')
  const repo = path.join(root, 'work')
  const other = path.join(root, 'other')
  const cfg = async (dir) => {
    await git(dir, ['config', 'user.email', 't@example.com'])
    await git(dir, ['config', 'user.name', 'T'])
  }
  await git(root, ['init', '-q', '--bare', '-b', 'main', remote])
  await git(root, ['clone', '-q', remote, repo])
  await cfg(repo)
  const commit = async (dir, name) => {
    await writeFile(path.join(dir, name), name)
    await git(dir, ['add', name])
    await git(dir, ['commit', '-q', '-m', name])
  }
  for (const n of ['c1', 'c2', 'c3']) await commit(repo, n)
  await git(repo, ['push', '-q', '-u', 'origin', 'main'])
  await git(root, ['clone', '-q', remote, other])
  await cfg(other)
  await commit(other, 'theirs')
  await git(other, ['push', '-q'])
  await commit(repo, 'mine')
  await git(repo, ['fetch', '-q'])

  const handlers = {}
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'work', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'work', path: repo, branch: null, hostId: null }] }
        if (method === 'settings.get') return { settings: { scanDepth: 0 } }
      }
    }
  })
  await handlers['scm.status']({})
  const page = await handlers['scm.graph']({ repo })
  assert.equal(page.filter, 'auto')
  assert.equal(page.current.id, 'refs/heads/main')
  assert.equal(page.remote.id, 'refs/remotes/origin/main')
  assert.equal(page.base, null) // base trùng upstream thì bỏ
  assert.deepEqual(page.items.map((i) => i.subject).sort(), ['c1', 'c2', 'c3', 'mine', 'theirs'])
  assert.deepEqual(page.items.slice(2).map((i) => i.subject), ['c3', 'c2', 'c1'])
  const c3 = page.items.find((i) => i.subject === 'c3')
  assert.equal(page.mergeBase, c3.id)
  assert.ok(page.allRefs.some((r) => r.id === 'refs/remotes/origin/main'))

  const p2 = await handlers['scm.graph']({ repo, skip: 3, limit: 3 })
  assert.deepEqual(p2.items.map((i) => i.subject), ['c2', 'c1'])
  // Orca từ chối cả câu trả lời nếu có field `undefined` (không phải JSON).
  assert.ok(!('allRefs' in p2))
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p2)), p2)

  const only = await handlers['scm.graph']({ repo, filter: ['refs/remotes/origin/main'] })
  assert.deepEqual(only.filter, ['refs/remotes/origin/main'])
  assert.ok(!only.items.some((i) => i.subject === 'mine'))
  const gone = await handlers['scm.graph']({ repo, filter: ['refs/heads/nope'] })
  assert.equal(gone.filter, 'auto')

  const cmp = await handlers['scm.compare']({ repo, from: page.mergeBase, to: 'refs/remotes/origin/main' })
  assert.deepEqual(cmp.files.map((f) => f.path), ['theirs'])

  await handlers['scm.run']({ repo, action: 'createTag', name: 'old', hash: c3.id })
  assert.equal((await git(repo, ['rev-parse', 'old'])).stdout.trim(), c3.id)

  // Auto = nhánh hiện tại + remote của nó + main + remote của main.
  await git(repo, ['switch', '-q', '-c', 'feat', 'main'])
  await commit(repo, 'feat1')
  await git(repo, ['push', '-q', '-u', 'origin', 'feat'])
  const auto = await handlers['scm.graph']({ repo })
  assert.deepEqual(auto.filterRefs, ['refs/heads/feat', 'refs/remotes/origin/feat', 'refs/heads/main', 'refs/remotes/origin/main'])
  assert.equal(auto.baseTwin.id, 'refs/remotes/origin/main')

  // main đi tiếp ở chỗ khác (HEAD, upstream, danh sách nhánh không đổi): refsKey phải đổi để panel tải lại Graph.
  const before = (await handlers['scm.status']({})).repos[0].refsKey
  await git(repo, ['update-ref', 'refs/heads/main', 'HEAD'])
  const after = (await handlers['scm.status']({})).repos[0].refsKey
  assert.match(before, /^[0-9a-f]{40}$/)
  assert.notEqual(after, before)
})
