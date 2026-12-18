// node --test worker/*.test.mjs
// Đường SSH chạy qua một `ssh` giả: bỏ các option, rồi chạy đúng chuỗi lệnh remote bằng `sh -c`
// trên máy này. Nhờ vậy test kiểm được quote của từng tham số mà không cần server thật.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import activate, { git } from './main.mjs'
import { hostResolver, isSafeAlias, resolveControlDir, shq, sshHost } from './runner.mjs'

async function fakeSsh(dir) {
  const file = path.join(dir, 'fake-ssh')
  await writeFile(file, [
    '#!/bin/sh',
    'while [ "$1" = "-o" ]; do shift 2; done',
    '[ "$1" = "--" ] && shift',
    'shift # alias',
    'exec sh -c "$1"',
    ''
  ].join('\n'))
  await chmod(file, 0o755)
  return file
}

test('shq and alias checks', () => {
  assert.equal(shq("it's"), `'it'\\''s'`)
  assert.ok(isSafeAlias('svbantru'))
  assert.ok(isSafeAlias('user@host.example'))
  assert.ok(!isSafeAlias('-oProxyCommand=x'))
  assert.ok(!isSafeAlias('a b'))
  assert.ok(!isSafeAlias('a;b'))
})

test('hostResolver maps ssh and runtime host ids to aliases', async () => {
  const aliasFor = hostResolver({
    listHosts: async () => ({
      hosts: [
        { kind: 'local', id: 'local', name: 'this machine' },
        { kind: 'ssh', id: 'ssh-1', name: 'svbantru' },
        { kind: 'ssh', id: 'ssh-2', name: 'bad alias' },
        { kind: 'environment', id: 'env-1', name: 'svbantru' },
        { kind: 'environment', id: 'env-2', name: 'nossh' }
      ]
    })
  })
  assert.equal(await aliasFor('local'), null)
  assert.equal(await aliasFor(null), null)
  assert.equal(await aliasFor('ssh:ssh-1'), 'svbantru')
  assert.equal(await aliasFor('runtime:env-1'), 'svbantru')
  assert.equal(await aliasFor('runtime:env-2'), undefined)
  assert.equal(await aliasFor('ssh:ssh-2'), undefined)
  assert.equal(await aliasFor('ssh:missing'), undefined)
})

test('SSH workspace: scan, status, stage, hunk, commit, .gitignore, trash and diff tab', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "scm ssh '")))
  const sshCommand = await fakeSsh(await mkdtemp(path.join(tmpdir(), 'scm-bin-')))
  // `gio trash` giả trên "remote": chuyển file sang một thư mục tạm.
  const trashDir = await mkdtemp(path.join(tmpdir(), 'scm-trash-'))
  const binDir = path.dirname(sshCommand)
  await writeFile(path.join(binDir, 'gio'), `#!/bin/sh\n[ "$1" = trash ] || exit 2\nshift; [ "$1" = -- ] && shift\nmv -- "$@" ${shq(trashDir)}/\n`)
  await chmod(path.join(binDir, 'gio'), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = `${binDir}:${oldPath}`
  const repo = path.join(root, 'api')
  await mkdir(path.join(root, 'node_modules', 'dep', '.git'), { recursive: true }) // bỏ qua
  await mkdir(path.join(root, '.hidden', 'x', '.git'), { recursive: true }) // bỏ qua
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@example.com'])
  await git(repo, ['config', 'user.name', 'T'])
  const weird = `a "b" $(echo pwned) 'c'.txt`
  await writeFile(path.join(repo, weird), 'one\ntwo\n')

  const handlers = {}
  const made = []
  const opened = []
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method, params) {
        if (method === 'editor.open') { opened.push(params); return { opened: true } }
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'remote', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'remote', path: root, branch: null, hostId: 'ssh:ssh-1' }] }
        if (method === 'settings.get') return { settings: { scanDepth: 3 } }
      }
    }
  }, {
    resolveAlias: async (hostId) => (hostId === 'ssh:ssh-1' ? 'fakehost' : undefined),
    makeSshHost: (alias) => { made.push(alias); return sshHost(alias, { sshCommand }) }
  })

  const status = await handlers['scm.status']()
  assert.equal(status.workspace.host, 'fakehost')
  assert.deepEqual(status.repos.map((r) => r.path), [repo])
  assert.deepEqual(status.repos[0].changes, [{ path: weird, status: 'U', untracked: true, add: 2, del: 0 }])
  assert.equal(status.repos[0].state, null)

  await handlers['scm.run']({ repo, action: 'stage', paths: [weird] })
  await handlers['scm.run']({ repo, action: 'commit', message: "first 'quoted' $(msg)" })
  const log = await git(repo, ['log', '-1', '--format=%s'])
  assert.equal(log.stdout.trim(), "first 'quoted' $(msg)")

  // Một hunk đi qua stdin của ssh.
  await writeFile(path.join(repo, weird), 'one\nTWO\n')
  const diff = (await handlers['scm.diff']({ repo, path: weird })).text
  const hunk = diff.slice(diff.indexOf('@@'))
  await handlers['scm.run']({ repo, action: 'hunk', path: weird, hunk })
  assert.equal((await handlers['scm.status']()).repos[0].staged[0].path, weird)

  await handlers['scm.run']({ repo, action: 'ignore', pattern: "*.log 'x'" })
  await handlers['scm.run']({ repo, action: 'ignore', pattern: "*.log 'x'" })
  assert.equal(await readFile(path.join(repo, '.gitignore'), 'utf8'), "*.log 'x'\n")

  // Discard untracked vào thùng rác qua `gio trash` (ở đây là script giả chuyển file sang một thư mục).
  await writeFile(path.join(repo, 'junk.tmp'), 'x')
  assert.equal((await handlers['scm.status']()).trash, true)
  await handlers['scm.run']({ repo, action: 'discard', untracked: ['junk.tmp'], trash: true })
  assert.equal(await readFile(path.join(trashDir, 'junk.tmp'), 'utf8'), 'x')
  process.env.PATH = oldPath

  // Diff trong tab: file .scmdiff ghi qua ssh vào .git/scm-diff/, mở bằng đường dẫn tương đối với workspace.
  await handlers['scm.openDiffTab']({ repo, path: weird, staged: true }) // hunk TWO đã stage ở trên
  assert.equal(opened.at(-1).path, `api/.git/scm-diff/index-${weird}.scmdiff`)
  const doc = JSON.parse(await readFile(path.join(repo, '.git', 'scm-diff', `index-${weird}.scmdiff`), 'utf8'))
  assert.equal(doc.left, `${weird} (HEAD)`)
  assert.match(doc.diff, /^\+TWO$/m)

  assert.deepEqual(made, ['fakehost']) // một host SSH dùng chung cho mọi lần gọi
  await assert.rejects(handlers['scm.diff']({ repo, path: '../escape' }), /Bad file path/)
})

test('SSH host reports a dead connection as unavailable', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scm-bin-'))
  const file = path.join(dir, 'dead-ssh')
  await writeFile(file, '#!/bin/sh\necho "ssh: connect to host x port 22: Connection refused" >&2\nexit 255\n')
  await chmod(file, 0o755)
  const h = sshHost('deadhost', { sshCommand: file })
  await assert.rejects(h.git('/tmp', ['status']), (e) => e.code === 'unavailable' && /Connection refused/.test(e.message))
})

test('a git status that is too slow falls back to tracked files only and says so', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-slow-')))
  await git(root, ['init', '-q', '-b', 'main'])
  await git(root, ['config', 'user.email', 't@example.com'])
  await git(root, ['config', 'user.name', 'T'])
  await writeFile(path.join(root, 'tracked.txt'), 'a\n')
  await git(root, ['add', '.'])
  await git(root, ['commit', '-qm', 'a'])
  await writeFile(path.join(root, 'tracked.txt'), 'b\n')
  await writeFile(path.join(root, 'untracked.txt'), 'u\n')
  // `ssh` giả chậm 3s khi được hỏi file untracked, như một repo ở thư mục home.
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'scm-bin-')), 'slow-ssh')
  await writeFile(file, '#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\n[ "$1" = "--" ] && shift\nshift\ncase "$1" in *untracked-files=all*) sleep 3;; esac\nexec sh -c "$1"\n')
  await chmod(file, 0o755)
  const handlers = {}
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'w', displayName: 'home', branch: '' }
        if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'home', path: root, branch: null, hostId: 'ssh:x' }] }
        if (method === 'settings.get') return { settings: { scanDepth: 0 } }
      }
    }
  }, { resolveAlias: async () => 'slowhost', makeSshHost: (alias) => sshHost(alias, { sshCommand: file }), statusTimeoutMs: 500 })

  const first = (await handlers['scm.status']()).repos[0]
  assert.equal(first.error, undefined)
  assert.equal(first.untrackedSkipped, true)
  assert.deepEqual(first.changes, [{ path: 'tracked.txt', status: 'M', add: 1, del: 1 }])
  const started = Date.now()
  const again = (await handlers['scm.status']()).repos[0] // nhớ repo chậm: không chờ timeout lần nữa
  assert.equal(again.untrackedSkipped, true)
  assert.ok(Date.now() - started < 2500)
})

test('a workspace on an Orca environment is found through `orca worktree list --environment` and runs over ssh', async () => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'scm-env-')))
  await git(repo, ['init', '-q', '-b', 'main'])
  await writeFile(path.join(repo, 'a.txt'), 'a\n')
  const sshCommand = await fakeSsh(await mkdtemp(path.join(tmpdir(), 'scm-bin-')))
  const cli = []
  const handlers = {}
  activate({
    log() {},
    panels: { handle: (name, fn) => { handlers[name] = fn }, post() {} },
    host: {
      async call(method) {
        // Context chỉ có id; workspace.list chỉ có workspace của runtime máy này.
        if (method === 'workspace.readContext') return { workspaceId: 'identity:wt2:local:inst-1', displayName: 'main', branch: 'main' }
        // Có sẵn workspace local trùng cả tên lẫn nhánh `main`: không được ghép nhầm vào đó.
        if (method === 'workspace.list') return { workspaces: [{ id: 'other::/local/main', kind: 'worktree', name: 'main', path: '/local/main', branch: 'main', hostId: null }] }
        if (method === 'settings.get') return { settings: { scanDepth: 0 } }
      }
    }
  }, {
    resolveAlias: async (hostId) => (hostId === 'runtime:env-1' ? 'envhost' : undefined),
    makeSshHost: (alias) => sshHost(alias, { sshCommand }),
    runOrcaFile: async (args) => {
      cli.push(args.join(' '))
      if (args[0] === 'host') return { hosts: [{ kind: 'environment', id: 'env-0', name: 'other' }, { kind: 'environment', id: 'env-1', name: 'envhost' }] }
      if (args.at(-1) === 'envhost') return { worktrees: [{ id: 'r::' + repo, identity: { key: 'wt2:local:inst-1' }, path: repo, displayName: 'main' }] }
      return { worktrees: [] }
    }
  })
  const status = await handlers['scm.status']()
  assert.deepEqual(status.workspace, { id: 'identity:wt2:local:inst-1', name: 'main', kind: 'worktree', path: repo, remote: true, host: 'envhost' })
  assert.deepEqual(status.repos[0].changes.map((f) => f.path), ['a.txt'])
  await handlers['scm.status']()
  assert.equal(cli.filter((c) => c.startsWith('worktree')).length, 2) // nhớ theo id: không tra lại lần sau
})

test('SSH ControlPath uses a private 0700 directory outside /tmp root and fits socket limits', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scm-ctl-'))
  const controlDir = path.join(dir, 'sock')
  const argsFile = path.join(dir, 'args.txt')
  const sshSpy = path.join(dir, 'spy-ssh')
  await writeFile(sshSpy, `#!/bin/sh\nprintf '%s\\n' "$@" > ${shq(argsFile)}\nexit 0\n`)
  await chmod(sshSpy, 0o755)
  const h = sshHost('myhost', { sshCommand: sshSpy, controlDir })
  await h.rm('/tmp/unused')
  const args = (await readFile(argsFile, 'utf8')).trim().split('\n')
  const cpOpt = args.find((a) => a.startsWith('ControlPath='))
  assert.ok(cpOpt, 'passes ControlPath option')
  const cp = cpOpt.slice('ControlPath='.length)
  assert.ok(cp.startsWith(controlDir + path.sep) && cp.endsWith('/%C'))
  assert.notEqual(path.dirname(cp), '/tmp')
  const st = await lstat(path.dirname(cp))
  assert.equal(st.mode & 0o777, 0o700)
  // Default resolved dir must stay within OpenSSH socket path length limit even with 40-char %C.
  const def = resolveControlDir()
  assert.ok(path.join(def, 'a'.repeat(40)).length <= 103)
  assert.equal((await lstat(def)).mode & 0o777, 0o700)
  // Rejects symlinks as control directory override and falls back cleanly.
  const link = path.join(dir, 'link')
  await symlink(controlDir, link)
  assert.notEqual(resolveControlDir(link), link)
})
