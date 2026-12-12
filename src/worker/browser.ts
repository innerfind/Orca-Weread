// 找浏览器、后台启动、整棵进程树关闭、清理上次残留。
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import path from 'node:path'

export type BrowserHandle = {
  pid: number
  /** 浏览器级 CDP 地址，形如 ws://127.0.0.1:PORT/devtools/browser/GUID。 */
  wsUrl: string
  exe: string
  /** 浏览器进程退出时兑现。 */
  exited: Promise<void>
  /** 杀掉整棵进程树，并等它真的退出（最多等 waitMs 毫秒）。 */
  kill(waitMs?: number): Promise<void>
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function dataRoot(): string {
  const p = platform()
  if (p === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'OrcaWeread')
  if (p === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'OrcaWeread')
  return path.join(process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local', 'share'), 'OrcaWeread')
}

/** 插件专用的浏览器配置目录：登录状态只保存在这里，和平时用的浏览器完全分开。 */
export function profileDir(): string {
  return path.join(dataRoot(), 'browser-profile')
}

export function findBrowser(custom: string): string | null {
  if (custom && existsSync(custom)) return custom
  const candidates: string[] = []
  const p = platform()
  if (p === 'win32') {
    // worker 的环境变量被精简过，ProgramFiles 不一定在，写死兜底。
    const bases = [
      process.env['ProgramFiles(x86)'],
      process.env.ProgramFiles,
      'C:\\Program Files (x86)',
      'C:\\Program Files',
      process.env.LOCALAPPDATA
    ].filter((value): value is string => Boolean(value))
    for (const base of bases) candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    for (const base of bases) candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  } else if (p === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    )
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    )
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function run(file: string, args: string[], timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs }, () => resolve())
  })
}

async function killTree(pid: number): Promise<void> {
  if (platform() === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F'])
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    /* 进程组不存在就直接杀 */
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* 已经没了 */
  }
}

/** 上次 worker 被强杀时，后台浏览器可能还活着；按配置目录精确找出来杀掉（不会碰你平时用的浏览器）。 */
async function killStale(dir: string, log: (message: string) => void): Promise<void> {
  const pidFile = path.join(dir, 'orca-weread.pid')
  const portFile = path.join(dir, 'DevToolsActivePort')
  if (!existsSync(pidFile) && !existsSync(portFile)) return
  // 记录的主进程已经不在了（正常退出但来不及删标记）：它的子进程会跟着退出，只清标记，不用慢吞吞地查进程。
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    if (!alive) {
      rmSync(pidFile, { force: true })
      rmSync(portFile, { force: true })
      return
    }
  }
  log('发现上次残留的后台浏览器标记，先清理')
  if (platform() === 'win32') {
    const needle = dir.replace(/'/g, "''")
    const script =
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('" +
      needle +
      "') -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 20_000)
  } else {
    await run('pkill', ['-f', `--user-data-dir=${dir}`])
  }
  await sleep(300)
  rmSync(pidFile, { force: true })
  rmSync(portFile, { force: true })
}

export async function launchBrowser(exe: string, dir: string, log: (message: string) => void): Promise<BrowserHandle> {
  mkdirSync(dir, { recursive: true })
  await killStale(dir, log)

  const pidFile = path.join(dir, 'orca-weread.pid')
  const portFile = path.join(dir, 'DevToolsActivePort')
  rmSync(portFile, { force: true })

  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--hide-scrollbars',
    '--mute-audio',
    '--lang=zh-CN',
    '--window-size=1280,900',
    'about:blank'
  ]
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true, detached: platform() !== 'win32' })
  const pid = child.pid
  if (!pid) {
    // spawn 失败时 Node 还会异步发出 error，避免整个 worker 跟着退出。
    child.once('error', () => {})
    throw new Error('启动浏览器失败，请检查浏览器路径和执行权限。')
  }

  let exitedFlag = false
  const exited = new Promise<void>((resolve) => {
    const done = () => {
      exitedFlag = true
      // 被强杀时浏览器来不及删这两个标记，这里替它删，下次启动就不用当“残留”处理了。
      rmSync(pidFile, { force: true })
      rmSync(portFile, { force: true })
      resolve()
    }
    child.once('exit', done)
    child.once('error', done)
  })
  writeFileSync(pidFile, String(pid))

  const kill = async (waitMs = 3000) => {
    if (exitedFlag) return
    await killTree(pid)
    await Promise.race([exited, sleep(waitMs)])
    rmSync(pidFile, { force: true })
  }

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (exitedFlag) throw new Error('浏览器启动后马上退出了（可能这个配置目录正被另一个浏览器占用）')
    if (existsSync(portFile)) {
      const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/)
      if (port && wsPath) {
        log('后台浏览器已启动')
        return { pid, wsUrl: `ws://127.0.0.1:${port}${wsPath}`, exe, exited, kill }
      }
    }
    await sleep(100)
  }
  await kill()
  throw new Error('等待浏览器调试端口超时')
}
