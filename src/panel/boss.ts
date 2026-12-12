// 老板键伪装层的内容：假代码 / 假日志 / 空白。

const CODE = `import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

// Static asset server for local preview builds.
const ROOT = path.resolve(process.cwd(), 'dist')
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml'
}

type CacheEntry = { body: Buffer; type: string; at: number }
const cache = new Map<string, CacheEntry>()
const TTL_MS = 30_000

function resolveFile(urlPath: string): string | null {
  const clean = decodeURIComponent(urlPath.split('?')[0])
  const target = path.join(ROOT, clean === '/' ? 'index.html' : clean)
  // Refuse anything that escapes the build directory.
  return target.startsWith(ROOT) ? target : null
}

async function load(file: string): Promise<CacheEntry> {
  const hit = cache.get(file)
  if (hit && Date.now() - hit.at < TTL_MS) return hit
  const body = await readFile(file)
  const type = TYPES[path.extname(file)] ?? 'application/octet-stream'
  const entry = { body, type, at: Date.now() }
  cache.set(file, entry)
  return entry
}

const server = createServer(async (req, res) => {
  const file = resolveFile(req.url ?? '/')
  if (!file) {
    res.writeHead(403).end('forbidden')
    return
  }
  try {
    const { body, type } = await load(file)
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404).end('not found')
  }
})

const port = Number(process.env.PORT ?? 4173)
server.listen(port, () => {
  console.log(\`preview ready on http://localhost:\${port}\`)
})

process.on('SIGINT', () => server.close(() => process.exit(0)))
`

const LOG_TEMPLATES = [
  'INFO  compile  transformed {n} modules in {ms}ms',
  'INFO  cache    hit ratio {p}% ({n} entries)',
  'DEBUG worker   task {n} dequeued, waiting={w}',
  'INFO  http     GET /api/v1/items?page={w} 200 {ms}ms',
  'INFO  http     POST /api/v1/sync 202 {ms}ms',
  'WARN  retry    upstream timeout, attempt {w}/3',
  'DEBUG gc       heap used {n}MB / 512MB',
  'INFO  watch    change detected: src/components/List.tsx',
  'INFO  compile  incremental build finished in {ms}ms',
  'DEBUG db       query ok rows={n} took {ms}ms',
  'INFO  queue    flushed {n} events'
]

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0')
}

function randomLog(): string {
  const now = new Date()
  const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
  const template = LOG_TEMPLATES[Math.floor(Math.random() * LOG_TEMPLATES.length)]
  const line = template
    .replace('{n}', String(Math.floor(Math.random() * 900) + 12))
    .replace('{ms}', String(Math.floor(Math.random() * 180) + 3))
    .replace('{p}', String(Math.floor(Math.random() * 30) + 68))
    .replace('{w}', String(Math.floor(Math.random() * 3) + 1))
  return `${stamp} ${line}`
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlight(line: string): string {
  const safe = escapeHtml(line)
  if (/^\s*\/\//.test(line)) return `<span class="c">${safe}</span>`
  return safe.replace(/\b(import|from|const|type|function|async|await|return|if|try|catch|new|process|server)\b/g, '<span class="k">$1</span>')
}

export type BossStyle = 'code' | 'log' | 'blank'

export function startBoss(target: HTMLElement, style: BossStyle): () => void {
  target.innerHTML = ''
  if (style === 'blank') return () => {}

  if (style === 'code') {
    target.innerHTML = CODE.split('\n')
      .map((line, index) => `<span class="n">${String(index + 1).padStart(3)}  </span>${highlight(line)}`)
      .join('\n')
    return () => {}
  }

  const lines: string[] = []
  for (let i = 0; i < 40; i++) lines.push(randomLog())
  const render = () => {
    target.textContent = lines.join('\n')
  }
  render()
  const timer = setInterval(() => {
    lines.push(randomLog())
    if (lines.length > 80) lines.shift()
    render()
  }, 1200)
  return () => clearInterval(timer)
}
