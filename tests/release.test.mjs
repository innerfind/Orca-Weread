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
  assert.ok(readme.includes('orca plugin install innerfind/Orca-Weread@v' + manifest.version))
  assert.ok(readme.includes(manifest.engines.orca.replace('>=', '≥ ')))
  assert.ok((await read('LICENSE')).startsWith(manifest.license + ' License'))
})

test('市场名称和简介保留中英文别名，侧栏标题保持简短', async () => {
  const { name, description, contributes } = JSON.parse(await read('orca-plugin.json'))
  assert.ok(name.includes('微信读书') && name.includes('WeRead'))
  for (const alias of ['Weixin', 'WeChat', 'Wexin']) {
    assert.ok(description.toLowerCase().includes(alias.toLowerCase()), alias)
  }
  assert.equal(contributes.panels.find(panel => panel.id === 'reader')?.title, '微信读书')
})

test('商城图标、封面和三张功能截图符合发布规格', async () => {
  const {icon, cover, screenshots} = JSON.parse(await read('orca-plugin.json'))
  const media = async (path, limitKiB) => {
    assert.match(path, /^assets\/marketplace\/[a-z-]+\.(png|jpg)$/)
    const data = await readFile(join(root, path))
    assert.ok(data.length <= limitKiB * 1024, path)
    return data
  }
  function pngSize(data) {
    assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    return [data.readUInt32BE(16), data.readUInt32BE(20)]
  }
  assert.deepEqual(pngSize(await media(icon, 256)), [256, 256])
  assert.ok(cover.alt.trim())
  const jpeg = await media(cover.path, 1024)
  assert.equal(jpeg.readUInt16BE(0), 0xffd8)
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9)
  assert.deepEqual(screenshots.map(s => s.path), ['workspace', 'focus', 'privacy'].map(name => 'assets/marketplace/' + name + '.png'))
  for (const shot of screenshots) {
    assert.ok(shot.alt.trim() && shot.caption.trim(), shot.path)
    assert.deepEqual(pngSize(await media(shot.path, 1536)), [1600, 1000])
  }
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
  const intro = readme.split('## 安装')[0].replace(/<details\b[\s\S]*?<\/details>/gi, '')
  const images = [...intro.matchAll(/!\[[^\]]*\]\(([^)]+)\)|<img\b[^>]*\bsrc="([^"]+)"/gi)]
    .map(m => m[1] || m[2])
  const overview = images.indexOf('assets/readme/orca-overview.png')
  assert.ok(overview >= 0 && images.indexOf(demo) > overview, 'README 应先展示整窗静态图，再展示操作动图')
  const gif = await readFile(join(root, demo))
  assert.equal(gif.subarray(0, 6).toString(), 'GIF89a')
  assert.equal(gif.at(-1), 0x3b)
  assert.ok(gif.includes('NETSCAPE2.0'), 'GIF should loop')
})
