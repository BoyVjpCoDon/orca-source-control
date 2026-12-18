// Icon theme đang bật trong Orca, để panel vẽ icon file/folder như VS Code lấy từ file icon theme.
// Host API không có hàm này, nên đọc dữ liệu nội bộ của Orca (chỉ đọc):
//   <userData>/orca-profile-index.json        -> profile đang dùng
//   profiles/<id>/profile-state.db            -> settings.pluginIconTheme = "plugin:<pluginKey>/<themeId>"
//   plugins/<pluginKey>/current -> <hash>/orca-plugin.json -> contributes.iconThemes[id].path
// Orca đổi cách lưu thì trả null: panel chỉ mất icon, không hỏng gì khác.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { execProcess } from './runner.mjs'

const CACHE_MS = 15_000
const MAX_ICON = 64 * 1024

export function userDataDir(platform = process.platform, env = process.env, home = homedir()) {
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}
const inside = (dir, p) => p.startsWith(dir + path.sep)

/** Theme id đang bật (vd "plugin:stablyai.orca-material-icons/material"), hoặc null. */
async function activeThemeId(dataDir) {
  const index = JSON.parse(await readFile(path.join(dataDir, 'orca-profile-index.json'), 'utf8'))
  const profile = String(index.activeProfileId || 'local-default')
  if (!/^[A-Za-z0-9._-]+$/.test(profile) || /^\.+$/.test(profile)) return null
  const db = path.join(dataDir, 'profiles', profile, 'profile-state.db')
  // Thử `-readonly` trước (đúng khi Orca đang mở DB ở chế độ WAL); lỗi (WAL chưa có -shm, kết nối chỉ đọc không tạo
  // được) thì đọc kiểu `immutable=1`. Đọc trúng lúc Orca đang ghi mà ra dữ liệu hỏng thì chỉ mất icon tạm thời.
  const sql = "select json_extract(payload, '$.pluginIconTheme') from profile_state_documents where domain = 'settings'"
  let r = await execProcess('sqlite3', ['-readonly', db, sql], { timeoutMs: 5_000 })
  if (r.code !== 0) r = await execProcess('sqlite3', [`file:${encodeURI(db)}?immutable=1`, sql], { timeoutMs: 5_000 })
  const id = r.code === 0 ? r.stdout.trim() : ''
  return id || null
}

/** Đọc theme JSON của plugin: { id, dir, map }; map giữ nguyên dạng của Orca (giá trị là path icon trong plugin). */
async function loadTheme(dataDir, id) {
  const m = /^plugin:([a-z0-9][a-z0-9._-]*)\/([A-Za-z0-9._-]+)$/.exec(id)
  if (!m) return null
  const [, pluginKey, themeId] = m
  const base = path.join(dataDir, 'plugins', pluginKey)
  const hash = (await readFile(path.join(base, 'current'), 'utf8')).trim()
  if (!/^[0-9a-f]{16,128}$/.test(hash)) return null
  const dir = path.join(base, hash)
  const manifest = JSON.parse(await readFile(path.join(dir, 'orca-plugin.json'), 'utf8'))
  const entry = (manifest.contributes?.iconThemes ?? []).find((t) => t.id === themeId)
  if (!entry) return null
  const file = path.resolve(dir, entry.path)
  if (!inside(dir, file)) return null
  const t = JSON.parse(await readFile(file, 'utf8'))
  const pick = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'string')) : {})
  return {
    id,
    dir,
    map: {
      file: t.icons?.file ?? null,
      folder: t.icons?.folder ?? null,
      folderOpen: t.icons?.['folder-open'] ?? null,
      fileNames: pick(t.fileNames),
      fileExtensions: pick(t.fileExtensions),
      folderNames: pick(t.folderNames),
      folderNamesExpanded: pick(t.folderNamesExpanded)
    }
  }
}

export function iconThemeReader({ dataDir = userDataDir() } = {}) {
  let cached = null // { at, theme }
  const svgs = new Map() // path icon -> data URI
  async function current() {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.theme
    let theme = null
    try {
      const id = await activeThemeId(dataDir)
      theme = id ? (cached?.theme?.id === id ? cached.theme : await loadTheme(dataDir, id)) : null
    } catch {
      theme = null
    }
    if (theme?.id !== cached?.theme?.id) svgs.clear()
    cached = { at: Date.now(), theme }
    return theme
  }
  // SVG của các icon panel cần, dạng data URI. Chỉ nhận path có trong theme hiện tại.
  async function icons(paths) {
    const theme = await current()
    if (!theme || !Array.isArray(paths)) return {}
    const m = theme.map
    const known = new Set([m.file, m.folder, m.folderOpen, ...Object.values(m.fileNames), ...Object.values(m.fileExtensions),
      ...Object.values(m.folderNames), ...Object.values(m.folderNamesExpanded)].filter(Boolean))
    const out = {}
    for (const p of paths.slice(0, 200)) {
      if (typeof p !== 'string' || !known.has(p) || !p.endsWith('.svg')) continue
      if (!svgs.has(p)) {
        const file = path.resolve(theme.dir, p)
        if (!inside(theme.dir, file)) continue
        const text = await readFile(file, 'utf8').catch(() => null)
        if (text == null || text.length > MAX_ICON) continue
        svgs.set(p, `data:image/svg+xml;base64,${Buffer.from(text).toString('base64')}`)
      }
      out[p] = svgs.get(p)
    }
    return out
  }
  return { current, icons }
}
