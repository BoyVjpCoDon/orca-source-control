// Nơi git chạy: `spawn('git')` cho repo local, `ssh <alias> …` cho workspace trên SSH host.
// Lệnh SSH chỉ ghép từ text cố định + từng tham số được single-quote POSIX (`shq`), nên input
// từ panel không bao giờ thành cú pháp shell ở máy remote.
import { execFile, spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import { access, appendFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

const MAX_OUTPUT = 32 * 1024 * 1024 // trần cứng cho stdout; vượt thì báo `truncated`, không cắt im lặng
const SSH_CONCURRENCY = 6 // sshd mặc định MaxSessions=10 cho một ControlMaster
const SKIP_DIRS = [
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'Pods', 'venv',
  '__pycache__', 'bower_components', 'DerivedData'
]
export const MAX_REPOS = 50
const MAC_TRASH = '/usr/bin/trash'
export const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0', // fail instead of hanging on a credential prompt nobody can see
  GIT_EDITOR: 'true', // never open an editor (rebase --continue, merge)
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_MERGE_AUTOEDIT: 'no',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C'
}

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

/** Single-quote một tham số cho POSIX shell. */
export function shq(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`
}

/** Alias SSH hợp lệ: không bắt đầu bằng `-`, không khoảng trắng hay ký tự shell. */
export function isSafeAlias(alias) {
  return typeof alias === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,200}$/.test(alias)
}

/** Chạy một tiến trình, gom stdout (tối đa `maxOutput`) và stderr. Không bao giờ qua shell local. `binary`: stdout là Buffer. */
export function execProcess(cmd, args, { cwd, env, input, timeoutMs = 30_000, maxOutput = MAX_OUTPUT, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd, args, { cwd, env: env ?? process.env, windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    child.stdin.on('error', () => {}) // git may exit before reading it all
    child.stdin.end(input)
    const out = []
    let outLen = 0
    let truncated = false
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.stdout.on('data', (c) => {
      if (truncated) return
      if (outLen + c.length > maxOutput) {
        truncated = true
        out.push(c.subarray(0, maxOutput - outLen))
        child.kill()
        return
      }
      out.push(c)
      outLen += c.length
    })
    child.stderr.on('data', (c) => { if (stderr.length < 100_000) stderr += c })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error.code === 'ENOENT' ? fail('unavailable', `${cmd} is not installed or not on PATH.`) : error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const buf = Buffer.concat(out)
      resolve({ code, stdout: binary ? buf : buf.toString('utf8'), stderr, truncated, timedOut })
    })
  })
}

const exists = (p) => access(p).then(() => true, () => false)

// ---------- local ----------

/** Mọi repo tại hoặc dưới `root` (sâu tối đa `maxDepth`), cộng repo chứa `root`. Không đi vào symlink hay folder ẩn. */
async function findReposLocal(host, root, maxDepth) {
  const found = []
  const top = await host.git(root, ['rev-parse', '--show-toplevel']).catch(() => null)
  if (top && top.code === 0) found.push(await realpath(top.stdout.trim()).catch(() => top.stdout.trim()))
  async function walk(dir, depth) {
    if (found.length >= MAX_REPOS) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (entries.some((e) => e.name === '.git') && !found.includes(dir)) found.push(dir)
    if (depth >= maxDepth) return
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.includes(e.name)) await walk(path.join(dir, e.name), depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

export function localHost() {
  const host = {
    alias: null,
    path,
    git: (cwd, args, opts = {}) => execProcess('git', args, { ...opts, cwd, env: { ...process.env, ...GIT_ENV } }),
    realpath: (p) => realpath(p).catch(() => p),
    existsMany: (paths) => Promise.all(paths.map(exists)),
    findRepos: (root, maxDepth) => findReposLocal(host, root, maxDepth),
    rm: (p) => rm(p, { force: true }),
    // Bytes của một file (ảnh cho diff tab); null nếu không đọc được hoặc lớn hơn `max`.
    async readFileBuffer(file, max) {
      const st = await stat(file).catch(() => null)
      if (!st || !st.isFile() || st.size > max) return null
      return readFile(file)
    },
    async writeFile(file, text) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    },
    // Thùng rác: macOS 15 có /usr/bin/trash; không có thì panel hỏi xoá hẳn.
    canTrash: () => exists(MAC_TRASH),
    async trash(cwd, rels) {
      const r = await execProcess(MAC_TRASH, rels.map((p) => path.join(cwd, p)))
      if (r.code !== 0) throw fail('action_failed', r.stderr.trim() || 'Could not move the files to the Trash.')
    },
    // Thêm `line` vào cuối file (tạo nếu chưa có); trả 'present' nếu đã có đúng dòng đó.
    async appendLine(file, line) {
      const st = await lstat(file).catch(() => null)
      if (st && !st.isFile()) throw fail('action_failed', `${path.basename(file)} is not a regular file.`)
      const current = st ? await readFile(file, 'utf8') : ''
      if (current.split(/\r?\n/).includes(line)) return 'present'
      await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`)
      return 'added'
    }
  }
  return host
}

// ---------- SSH ----------

const MAX_CONTROL_PATH_SAFE = 86 // chừa chỗ cho hậu tố tạm ~17 ký tự khi OpenSSH bind socket (< 104 byte)

function ensurePrivateDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return true
  } catch {
    return false
  }
}

/** Thư mục riêng của user (0700) cho ControlMaster socket, tránh /tmp dùng chung và giữ path dưới giới hạn Unix socket. */
export function resolveControlDir(overrideDir) {
  if (overrideDir && ensurePrivateDir(overrideDir)) return overrideDir
  const uid = process.getuid?.() ?? 'user'
  const candidates = [
    process.env.XDG_RUNTIME_DIR && path.join(process.env.XDG_RUNTIME_DIR, 'orca-scm'),
    path.join(homedir(), '.ssh', 'orca-scm'),
    path.join(tmpdir(), `orca-scm-${uid}`)
  ].filter(Boolean)
  for (const limit of [MAX_CONTROL_PATH_SAFE, 103]) {
    for (const dir of candidates) {
      if (dir.length + 1 + 40 <= limit && ensurePrivateDir(dir)) return dir
    }
  }
  return mkdtempSync(path.join(tmpdir(), 'orca-scm-'))
}

const SSH_OPTS = [
  '-o', 'BatchMode=yes', // không bao giờ hỏi mật khẩu/passphrase
  '-o', 'ConnectTimeout=8',
  '-o', 'LogLevel=ERROR',
  '-o', 'ControlMaster=auto',
  '-o', 'ControlPersist=1800', // giữ kết nối chủ 30 phút sau lệnh cuối: quay lại workspace remote khỏi mở lại (~1s)
  '-o', 'ServerAliveInterval=15', // kết nối chết (Mac sleep, đổi mạng) bị bỏ sau ~30s thay vì làm lệnh treo
  '-o', 'ServerAliveCountMax=2'
]
// ssh chạy lệnh qua shell không-tương-tác nên PATH thiếu ~/.local/bin, ~/.cargo/bin: hook của git (vd. `uv run`) báo "not found".
const PATH_PREFIX = 'PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; export PATH;'
const ENV_PREFIX = `env ${Object.entries(GIT_ENV).map(([k, v]) => `${k}=${shq(v)}`).join(' ')}`

// Script sh cố định; tham số đi vào qua "$1" "$2"… nên không cần escape thêm.
const SH = {
  realpath: 'cd -P -- "$1" 2>/dev/null && pwd -P || printf "%s\\n" "$1"',
  existsMany: 'for p in "$@"; do if [ -e "$p" ]; then echo 1; else echo 0; fi; done',
  // In thư mục cha của mỗi `.git` sâu tối đa $2 cấp; bỏ folder ẩn và các folder build/deps.
  findRepos: `find "$1" -mindepth 1 -maxdepth "$2" \\( -name .git -print -prune \\) -o \\( -type d \\( -name '.*' ${SKIP_DIRS.map((d) => `-o -name ${shq(d)}`).join(' ')} \\) -prune \\) 2>/dev/null | head -n ${MAX_REPOS}`,
  rm: 'rm -f -- "$1"',
  writeFile: 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
  readFile: '[ -f "$1" ] && cat -- "$1"',
  canTrash: 'command -v gio >/dev/null 2>&1 && echo 1',
  trash: 'cd -- "$1" && shift && gio trash -- "$@"',
  appendLine: [
    'f=$1; line=$2',
    'if [ -e "$f" ] && [ ! -f "$f" ]; then echo notfile; exit 0; fi',
    'if [ -f "$f" ] && grep -qxF -- "$line" "$f"; then echo present; exit 0; fi',
    'if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then printf "\\n" >> "$f"; fi',
    'printf "%s\\n" "$line" >> "$f" && echo added'
  ].join('\n')
}

/** Hàng đợi giới hạn số phiên ssh chạy cùng lúc trên một host. */
function limiter(max) {
  let active = 0
  const queue = []
  const next = () => {
    if (active >= max || !queue.length) return
    active++
    const { fn, resolve, reject } = queue.shift()
    fn().then(resolve, reject).finally(() => { active--; next() })
  }
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next() })
}

/**
 * Host SSH. `sshCommand` chỉ để test thay `ssh` bằng script giả.
 * `remoteCommand` luôn là text cố định + tham số đã `shq`.
 */
export function sshHost(alias, { sshCommand = 'ssh', controlDir } = {}) {
  if (!isSafeAlias(alias)) throw fail('invalid_params', `Invalid SSH host alias "${alias}".`)
  const limit = limiter(SSH_CONCURRENCY)
  let controlPath = null
  const ssh = (remoteCommand, opts = {}) =>
    limit(() => {
      if (!controlPath) controlPath = path.join(resolveControlDir(controlDir), '%C')
      return execProcess(sshCommand, [...SSH_OPTS, '-o', `ControlPath=${controlPath}`, '--', alias, remoteCommand], {
        ...opts,
        env: { ...process.env, LC_ALL: 'C' }
      })
    })
  const sh = async (script, args, opts) => {
    const r = await ssh(`sh -c ${shq(script)} sh ${args.map(shq).join(' ')}`, opts)
    if (r.code === 255) throw fail('unavailable', `ssh ${alias}: ${r.stderr.trim() || 'connection failed'}`)
    return r
  }
  const host = {
    alias,
    path: path.posix,
    git: async (cwd, args, opts = {}) => {
      const r = await ssh(`${PATH_PREFIX} cd ${shq(cwd)} && exec ${ENV_PREFIX} git ${args.map(shq).join(' ')}`, opts)
      // 255 = ssh không kết nối được; git không bao giờ thoát với mã này.
      if (r.code === 255) throw fail('unavailable', `ssh ${alias}: ${r.stderr.trim() || 'connection failed'}`)
      return r
    },
    realpath: async (p) => (await sh(SH.realpath, [p])).stdout.trim() || p,
    existsMany: async (paths) => {
      if (!paths.length) return []
      return (await sh(SH.existsMany, paths)).stdout.trim().split('\n').map((l) => l === '1')
    },
    async findRepos(root, maxDepth) {
      const found = []
      const top = await host.git(root, ['rev-parse', '--show-toplevel']).catch(() => null)
      if (top && top.code === 0) found.push(top.stdout.trim())
      const { stdout } = await sh(SH.findRepos, [root, String(maxDepth + 1)])
      // `find` không theo thứ tự cố định; sort để cha đứng trước con như khi duyệt local.
      for (const line of stdout.split('\n').sort()) {
        const dir = line && path.posix.dirname(line)
        if (dir && !found.includes(dir) && found.length < MAX_REPOS) found.push(dir)
      }
      return found
    },
    rm: async (p) => { await sh(SH.rm, [p]) },
    async readFileBuffer(file, max) {
      const r = await sh(SH.readFile, [file], { binary: true, maxOutput: max })
      return r.code === 0 && !r.truncated ? r.stdout : null
    },
    async writeFile(file, text) {
      const r = await sh(SH.writeFile, [file], { input: text })
      if (r.code !== 0) throw fail('action_failed', r.stderr.trim() || `Could not write ${path.posix.basename(file)}.`)
    },
    canTrash: async () => (await sh(SH.canTrash, [])).stdout.trim() === '1',
    async trash(cwd, rels) {
      const r = await sh(SH.trash, [cwd, ...rels])
      if (r.code !== 0) throw fail('action_failed', r.stderr.trim() || 'Could not move the files to the trash.')
    },
    async appendLine(file, line) {
      const out = (await sh(SH.appendLine, [file, line])).stdout.trim()
      if (out === 'notfile') throw fail('action_failed', `${path.posix.basename(file)} is not a regular file.`)
      if (out !== 'added' && out !== 'present') throw fail('action_failed', `Could not write ${path.posix.basename(file)}.`)
      return out
    }
  }
  return host
}

// ---------- hostId -> alias ----------

const ORCA_CLI_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca'

/** Chạy `orca <args> --json`, trả `result` hoặc null. */
export function runOrcaJson(args, timeoutMs = 8_000) {
  const tryCli = (cli) => new Promise((resolve) => {
    execFile(cli, [...args, '--json'], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && err.code === 'ENOENT') return resolve(undefined)
      try {
        const parsed = JSON.parse(stdout)
        resolve(parsed.ok ? parsed.result : null)
      } catch {
        resolve(null)
      }
    })
  })
  return (async () => {
    for (const cli of [process.env.ORCA_CLI_COMMAND, 'orca', ORCA_CLI_FALLBACK].filter(Boolean)) {
      const r = await tryCli(cli)
      if (r !== undefined) return r
    }
    return null
  })()
}

/**
 * Map `hostId` của workspace (`ssh:<id>`, `runtime:<id>`) sang alias SSH.
 * `ssh:<id>`: tên SSH target trong `orca host list` (Orca nhập nó từ ~/.ssh/config).
 * `runtime:<id>`: tên Orca environment đã pair, nếu trùng tên một SSH target.
 */
export function hostResolver({ listHosts = () => runOrcaJson(['host', 'list']), ttlMs = 60_000 } = {}) {
  let cache = null
  return async function aliasFor(hostId) {
    if (hostId == null || hostId === 'local') return null
    if (!cache || Date.now() - cache.at > ttlMs) {
      const res = await listHosts()
      cache = { at: Date.now(), hosts: res?.hosts ?? [] }
    }
    const [kind, ...rest] = String(hostId).split(':')
    const id = rest.join(':')
    const ssh = cache.hosts.filter((h) => h.kind === 'ssh')
    let name = null
    if (kind === 'ssh') name = ssh.find((h) => h.id === id)?.name ?? null
    else if (kind === 'runtime') {
      const env = cache.hosts.find((h) => h.kind === 'environment' && h.id === id)
      name = env && ssh.some((h) => h.name === env.name) ? env.name : null
    }
    if (!name) {
      cache = null // host mới thêm thì lần sau đọc lại
      return undefined
    }
    return isSafeAlias(name) ? name : undefined
  }
}
