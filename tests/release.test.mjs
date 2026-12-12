import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFile(join(root, file), 'utf8')

test('README 与清单版本、最低 Orca 版本、许可一致', async () => {
  const manifest = JSON.parse(await read('orca-plugin.json'))
  const readme = await read('README.md')
  assert.ok(readme.includes(manifest.version))
  assert.ok(readme.includes(manifest.engines.orca.replace('>=', '≥ ')))
  assert.ok((await read('LICENSE')).startsWith(manifest.license + ' License'))
})

test('README 链接、静态截图、演示 GIF 和页内锚点有效', async () => {
  const readme = await read('README.md')
  const paths = [...readme.matchAll(/\]\(([^)]+)\)|(?:src|href)="([^"]+)"/g)].map(m => m[1] || m[2])
  for (const path of paths) {
    if (/^https?:/.test(path)) continue
    if (path.startsWith('#')) {
      assert.ok(readme.split('\n').some(line => line.trim().replace(/^#+ /, '') === path.slice(1)), path)
    } else {
      assert.ok(!path.includes('.orca/'), path)
      assert.ok((await stat(join(root, path))).size > 0, path)
    }
  }
  const demo = 'assets/readme/reader-demo.gif'
  assert.ok(paths.includes(demo))
  const gif = await readFile(join(root, demo))
  assert.equal(gif.subarray(0, 6).toString(), 'GIF89a')
  assert.equal(gif.at(-1), 0x3b)
  assert.ok(gif.includes('NETSCAPE2.0'), 'GIF should loop')
})
