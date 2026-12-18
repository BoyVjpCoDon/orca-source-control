// node --test worker/*.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execProcess } from './runner.mjs'
import { iconThemeReader, userDataDir } from './icons.mjs'

// Dựng thư mục dữ liệu Orca giả: profile index, profile-state.db (sqlite) và một plugin icon theme.
async function fakeOrca(setting) {
  const dir = await mkdtemp(path.join(tmpdir(), 'scm-orca-'))
  await writeFile(path.join(dir, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'p1' }))
  await mkdir(path.join(dir, 'profiles', 'p1'), { recursive: true })
  const payload = JSON.stringify({ pluginIconTheme: setting }).replace(/'/g, "''")
  const r = await execProcess('sqlite3', [path.join(dir, 'profiles', 'p1', 'profile-state.db'),
    `create table profile_state_documents (domain text primary key, payload text); insert into profile_state_documents values ('settings', '${payload}');`])
  assert.equal(r.code, 0, r.stderr)
  const plug = path.join(dir, 'plugins', 'acme.icons')
  await mkdir(path.join(plug, 'abcdef0123456789', 'icons'), { recursive: true })
  await writeFile(path.join(plug, 'current'), 'abcdef0123456789\n')
  await writeFile(path.join(plug, 'abcdef0123456789', 'orca-plugin.json'), JSON.stringify({ contributes: { iconThemes: [{ id: 'dark', path: 'icons/theme.json' }] } }))
  await writeFile(path.join(plug, 'abcdef0123456789', 'icons', 'theme.json'), JSON.stringify({
    schemaVersion: 1,
    icons: { file: 'icons/file.svg', folder: 'icons/folder.svg', 'folder-open': 'icons/folder-open.svg' },
    fileNames: { 'package.json': 'icons/nodejs.svg' },
    fileExtensions: { ts: 'icons/ts.svg' },
    folderNames: { src: 'icons/folder-src.svg' },
    folderNamesExpanded: { src: 'icons/folder-src-open.svg' }
  }))
  await writeFile(path.join(plug, 'abcdef0123456789', 'icons', 'ts.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  await writeFile(path.join(dir, 'secret.svg'), '<svg/>')
  return dir
}

test('reads the icon theme Orca has selected and serves only its SVGs', async () => {
  const reader = iconThemeReader({ dataDir: await fakeOrca('plugin:acme.icons/dark') })
  const theme = await reader.current()
  assert.equal(theme.id, 'plugin:acme.icons/dark')
  assert.equal(theme.map.fileExtensions.ts, 'icons/ts.svg')
  assert.equal(theme.map.folderOpen, 'icons/folder-open.svg')
  const icons = await reader.icons(['icons/ts.svg', '../../../secret.svg', 'icons/missing.svg'])
  assert.deepEqual(Object.keys(icons), ['icons/ts.svg'])
  assert.match(icons['icons/ts.svg'], /^data:image\/svg\+xml;base64,/)
})

test('no icon theme, an unknown theme or unreadable data gives null', async () => {
  assert.equal(await iconThemeReader({ dataDir: await fakeOrca(null) }).current(), null)
  assert.equal(await iconThemeReader({ dataDir: await fakeOrca('plugin:acme.icons/nope') }).current(), null)
  assert.equal(await iconThemeReader({ dataDir: await fakeOrca('plugin:../../x/dark') }).current(), null)
  assert.equal(await iconThemeReader({ dataDir: path.join(tmpdir(), 'does-not-exist') }).current(), null)
  const traversalDir = await fakeOrca('plugin:acme.icons/dark')
  await writeFile(path.join(traversalDir, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: '..' }))
  assert.equal(await iconThemeReader({ dataDir: traversalDir }).current(), null)
})

test('userDataDir resolves Orca data path across platforms', () => {
  assert.equal(userDataDir('linux', { ORCA_USER_DATA_PATH: '/custom/orca' }, '/home/u'), '/custom/orca')
  assert.equal(userDataDir('darwin', {}, '/Users/u'), '/Users/u/Library/Application Support/orca')
  assert.equal(userDataDir('linux', {}, '/home/u'), '/home/u/.config/orca')
  assert.equal(userDataDir('linux', { XDG_CONFIG_HOME: '/xdg' }, '/home/u'), '/xdg/orca')
  assert.equal(userDataDir('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u'), path.join('C:\\Users\\u\\AppData\\Roaming', 'orca'))
})
