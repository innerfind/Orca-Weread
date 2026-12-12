// 阅读会话：管后台浏览器、推流画面、转发输入、导航、老板键状态。
// 只做三件事：让官方网页版跑起来、把画面传出去、把键鼠传进去。
// 不读取页面文字、不碰 Cookie、不往页面里注入任何脚本。
import type { OrcaWorkerApi } from 'orca/worker'
import { findBrowser, launchBrowser, profileDir } from './browser'
import type { BrowserHandle } from './browser'
import { CdpConnection } from './cdp'
import type { CdpEvent } from './cdp'
import type { InputEvent, ReaderNav, ReaderState, Viewport } from '../protocol'

export const HOME_URL = 'https://weread.qq.com/'
export const SHELF_URL = 'https://weread.qq.com/web/shelf'
const LAST_URL_KEY = 'lastUrl'
/** panels.post 单条上限 256 KiB（262144 字节），留出余量（base64 字符数）。 */
const MAX_FRAME_B64 = 250_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** 只允许在 weread.qq.com 及其子域里导航。 */
export function hostAllowed(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname
    return host === 'weread.qq.com' || host.endsWith('.weread.qq.com')
  } catch {
    return false
  }
}

const isHttp = (url: string) => /^https?:\/\//i.test(url)

/** 从 JPEG 的 SOF 段读出像素尺寸，只用于日志。 */
function jpegSize(base64: string): string {
  try {
    const buf = Buffer.from(base64.slice(0, 40_000), 'base64')
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++
        continue
      }
      const marker = buf[i + 1]
      if (marker >= 0xc0 && marker <= 0xc3) return `${buf.readUInt16BE(i + 7)}x${buf.readUInt16BE(i + 5)}`
      i += 2 + buf.readUInt16BE(i + 2)
    }
  } catch {
    /* 只是日志 */
  }
  return '?'
}

function cleanTitle(title: string): string {
  return title.replace(/\s*[-–—|]\s*微信读书\s*$/u, '').trim()
}

export class ReaderSession {
  state: ReaderState = { status: 'stopped', url: '', title: '', hidden: false }

  private orca: OrcaWorkerApi
  private handle?: BrowserHandle
  private conn?: CdpConnection
  private offConn?: () => void
  private starting?: Promise<void>
  private pageTargetId = ''
  private sid = ''
  private view: Viewport = { w: 480, h: 800, dpr: 1 }
  private quality = 90
  private captureScale = 1
  private captureFailures = 0
  private castRevision = 0
  private maxFps = 8
  private idleMs = 10 * 60_000
  private pageTheme: 'dark' | 'light' = 'dark'
  /** 用户在设置里选的画质（运行中画面太大时 quality 会被临时调低，这里留着原值用来判断设置有没有改）。 */
  private configuredQuality = 90

  /** 自上次取画面以来页面又变了。 */
  private dirty = false
  private capturing = false
  private activeCapture?: Promise<void>
  private viewportChanges = 0
  private lastLoggedSize = ''
  private castChain: Promise<void> = Promise.resolve()
  private statSince = 0
  private lastStatAt = 0
  private statFrames = 0
  private statMs = 0
  private statBytes = 0
  private frameTimer?: ReturnType<typeof setTimeout>
  private captureStartedAt = 0
  private lastFrameData = ''
  private lastPostedAt = 0
  private duplicateFrames = 0
  private seq = 0

  private lastTouch = Date.now()
  private idleTimer?: ReturnType<typeof setInterval>
  private popups = new Map<string, ReturnType<typeof setTimeout>>()
  private inputChain: Promise<void> = Promise.resolve()
  private inputRevision = 0
  private lastSavedUrl = ''
  private statusBarText = ''

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
  }

  // ───────── 对外接口 ─────────

  async open(opts: Viewport & { url?: string }): Promise<ReaderState> {
    this.touch()
    this.view = this.cleanView(opts)
    const fresh = !this.isRunning() || this.state.status === 'error'
    try {
      await this.ensureBrowser()
    } catch (error) {
      this.orca.log(`启动失败：${errorText(error)}`)
      this.setState({ status: 'error', message: errorText(error) })
      return this.state
    }
    try {
      // 刚打开时不要在 about:blank 与首次导航之间启动截图，部分 Edge 版本会等待旧页面。
      await this.applyViewport(false)
      if (opts.url && hostAllowed(opts.url)) await this.navigate(opts.url)
      else if (fresh) await this.navigate(await this.startUrl())
      if (!this.state.hidden) await this.startCast()
      if (this.isRunning()) this.setState({ status: 'ready' })
    } catch (error) {
      this.orca.log(`打开页面失败：${errorText(error)}`)
      this.setState({ status: 'error', message: errorText(error) })
    }
    return this.state
  }

  async resize(view: Viewport): Promise<void> {
    this.touch()
    const next = this.cleanView(view)
    const same = next.w === this.view.w && next.h === this.view.h && next.dpr === this.view.dpr
    if (same) return
    this.view = next
    if (!this.isRunning()) return
    await this.applyViewport()
  }

  /** 把当前状态推给所有打开的面板。 */
  announce(): void {
    this.setState({})
  }

  input(events: InputEvent[]): Promise<void> {
    this.touch()
    if (!this.isRunning()) {
      // 面板还以为浏览器在跑：告诉它真实状态。
      if (this.state.status === 'ready') this.setState({ status: 'stopped', message: '后台浏览器没有在运行' })
      else this.announce()
      return Promise.reject(Object.assign(new Error('后台浏览器没有在运行'), { code: 'unavailable' }))
    }
    if (this.state.hidden) return Promise.reject(Object.assign(new Error('伪装页已开启，请先恢复阅读'), { code: 'not_permitted' }))
    const revision = this.inputRevision
    const request = this.inputChain.then(async () => {
      for (const event of events) {
        // 即使隐藏后又立即恢复，也不重放上一轮的排队输入。
        if (revision !== this.inputRevision || !this.isRunning() || this.state.hidden) {
          throw Object.assign(new Error('阅读已暂停'), { code: 'cancelled' })
        }
        await this.dispatch(event)
      }
      if (events.some(e => e.t !== 'mouse' || e.type !== 'move' || e.buttons)) this.wakeCapture()
    })
    // 队列继续运行，但把本次失败返回面板，避免显示虚假的“已发送”。
    this.inputChain = request.catch((error) => this.orca.log(`输入转发失败：${errorText(error)}`))
    return request
  }

  async nav(nav: ReaderNav): Promise<ReaderState> {
    this.touch()
    if (!this.isRunning()) return this.state
    switch (nav.action) {
      case 'reload':
        await this.send('Page.reload')
        break
      case 'home':
        await this.navigate(HOME_URL)
        break
      case 'shelf':
        await this.navigate(SHELF_URL)
        break
      case 'url':
        if (!nav.url || !hostAllowed(nav.url)) throw Object.assign(new Error('只能打开微信读书的地址'), { code: 'invalid_params' })
        await this.navigate(nav.url)
        break
      case 'back':
      case 'forward':
        await this.stepHistory(nav.action === 'back' ? -1 : 1)
        break
    }
    return this.state
  }

  /** 老板键：隐藏时立刻停止推流，状态栏也换成中性文字。 */
  async setHidden(hidden: boolean): Promise<ReaderState> {
    this.touch()
    if (this.state.hidden === hidden) return this.state
    this.setState({ hidden })
    if (hidden) {
      this.stopCast()
    } else if (this.isRunning()) {
      await this.startCast().catch((error) => this.orca.log(`恢复推流失败：${errorText(error)}`))
    }
    return this.state
  }

  toggleHidden(): Promise<ReaderState> {
    return this.setHidden(!this.state.hidden)
  }

  async close(reason: string): Promise<ReaderState> {
    this.stopCast()
    this.clearTimers()
    const handle = this.handle
    const conn = this.conn
    this.handle = undefined
    this.conn = undefined
    this.offConn?.()
    this.offConn = undefined
    this.sid = ''
    this.pageTargetId = ''
    if (conn && !conn.closed) {
      // 先礼貌地关，让浏览器把登录状态写盘；超时再强杀。
      await Promise.race([conn.send('Browser.close', {}, undefined, 1500).catch(() => {}), sleep(1500)])
      conn.close()
    }
    await handle?.kill()
    this.setState({ status: 'stopped', message: reason })
    return this.state
  }

  async shutdown(): Promise<void> {
    this.stopCast()
    this.clearTimers()
    const handle = this.handle
    const conn = this.conn
    this.handle = undefined
    this.conn = undefined
    // Orca 只给 deactivate 2 秒，所以每一步都限时：
    // 先让浏览器自己退出（最多 0.8 + 0.5 秒），退不掉再强杀整棵进程树（最多再等 0.4 秒）。
    // taskkill 一启动就开始跑，我们不等它跑完，worker 退出后它也会继续。
    if (conn && !conn.closed) {
      await Promise.race([conn.send('Browser.close', {}, undefined, 800).catch(() => {}), sleep(800)])
      conn.close()
    }
    if (handle) {
      await Promise.race([handle.exited, sleep(500)])
      await Promise.race([handle.kill(0), sleep(400)])
    }
  }

  // ───────── 浏览器生命周期 ─────────

  private isRunning(): boolean {
    return Boolean(this.conn && !this.conn.closed && this.sid)
  }

  private ensureBrowser(): Promise<void> {
    if (this.isRunning()) return Promise.resolve()
    if (!this.starting) {
      this.starting = this.startBrowser().finally(() => {
        this.starting = undefined
      })
    }
    return this.starting
  }

  private async startBrowser(): Promise<void> {
    this.setState({ status: 'starting', message: undefined })
    const settings = await this.readSettings()
    this.quality = this.configuredQuality = settings.frameQuality
    this.maxFps = settings.maxFps
    this.idleMs = settings.idleStopMinutes * 60_000
    this.pageTheme = settings.pageTheme

    const exe = findBrowser(settings.browserPath)
    if (!exe) throw new Error('找不到 Edge 或 Chrome。请在插件设置里填写“浏览器路径”。')

    const handle = await launchBrowser(exe, profileDir(), (message) => this.orca.log(message))
    this.handle = handle
    void handle.exited.then(() => {
      if (this.handle === handle) void this.onBrowserGone('后台浏览器已退出')
    })

    try {
      const conn = await CdpConnection.connect(handle.wsUrl)
      this.conn = conn
      conn.onClose = () => {
        if (this.conn === conn) void this.onBrowserGone('与后台浏览器的连接断开了')
      }
      this.offConn = conn.on((event) => {
        this.onEvent(event).catch((error) => this.orca.log(`事件处理失败 ${event.method}：${errorText(error)}`))
      })

      const targets = await conn.send('Target.getTargets')
      let targetId: string | undefined = targets.targetInfos?.find((info: any) => info.type === 'page')?.targetId
      if (!targetId) targetId = (await conn.send('Target.createTarget', { url: 'about:blank' })).targetId
      this.pageTargetId = targetId as string
      const attached = await conn.send('Target.attachToTarget', { targetId, flatten: true })
      this.sid = attached.sessionId

      const version = await conn.send('Browser.getVersion')
      // headless 的 UA 里带 “HeadlessChrome”，换成普通浏览器写法，网页才按正常桌面浏览器排版。
      const userAgent = String(version.userAgent ?? '').replace('HeadlessChrome', 'Chrome')
      await this.send('Page.enable')
      await this.send('Emulation.setUserAgentOverride', {
        userAgent,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8'
      })
      await this.applyTheme()
      await conn.send('Target.setDiscoverTargets', { discover: true })
    } catch (error) {
      await this.close('启动失败').catch(() => {})
      throw error
    }

    this.startIdleTimer()
  }

  private async onBrowserGone(message: string): Promise<void> {
    if (!this.handle && !this.conn) return
    this.orca.log(message)
    await this.close(message).catch(() => {})
  }

  private startIdleTimer(): void {
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastTouch > this.idleMs) void this.close('闲置时间过长，已关闭后台浏览器（登录状态保留）')
    }, 30_000)
    this.idleTimer.unref?.()
  }

  private clearTimers(): void {
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = undefined
    for (const timer of this.popups.values()) clearTimeout(timer)
    this.popups.clear()
  }

  private touch(): void {
    this.lastTouch = Date.now()
  }

  // ───────── 事件 ─────────

  private async onEvent(event: CdpEvent): Promise<void> {
    const { method, params } = event
    if (event.sessionId && event.sessionId === this.sid) {
      switch (method) {
        case 'Page.screencastFrame':
          this.onFrame(params)
          return
        case 'Page.frameNavigated':
          await this.onFrameNavigated(params.frame)
          return
        case 'Page.javascriptDialogOpening':
          await this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
          return
      }
      return
    }
    if (event.sessionId) return

    switch (method) {
      case 'Target.targetCreated':
        this.onTargetSeen(params.targetInfo)
        return
      case 'Target.targetInfoChanged': {
        const info = params.targetInfo
        if (info?.targetId === this.pageTargetId) {
          const title = cleanTitle(String(info.title ?? ''))
          const url = String(info.url ?? '')
          const bareUrl = url.replace(/^https?:\/\//i, '')
          const patch: Partial<ReaderState> = {}
          // 页面还没设置标题时，浏览器会拿网址当标题，这种不要。
          const placeholder = !title || title === bareUrl || /^(about:blank|https?:\/\/)/i.test(title)
          if (title !== this.state.title && !placeholder) patch.title = title
          if (hostAllowed(url) && url !== this.state.url) patch.url = url
          if (Object.keys(patch).length) this.setState(patch)
        } else {
          this.onTargetSeen(info)
        }
        return
      }
      case 'Target.targetCrashed':
        if (params.targetId === this.pageTargetId) {
          this.orca.log('页面崩溃，重新加载')
          await this.send('Page.reload').catch(() => {})
        }
        return
      case 'Target.targetDestroyed':
        if (params.targetId === this.pageTargetId) await this.onBrowserGone('阅读页面被关闭了')
        else this.forgetPopup(params.targetId)
        return
    }
  }

  private async onFrameNavigated(frame: any): Promise<void> {
    if (!frame || frame.parentId) return
    const url = String(frame.url ?? '')
    if (!isHttp(url)) return
    if (!hostAllowed(url)) {
      // 页面想跳到站外：退回去，把链接交给用户决定。
      this.orca.panels.post('reader.external', { url })
      await this.stepHistory(-1).catch(() => {})
      return
    }
    this.resetCaptureQuality()
    this.setState({ url })
    void this.saveLastUrl(url)
  }

  /** 页面用 target=_blank 或 window.open 开的新窗口：关掉，把地址转到主页面里。 */
  private onTargetSeen(info: any): void {
    if (!info || info.type !== 'page' || info.targetId === this.pageTargetId) return
    const targetId = String(info.targetId)
    const url = String(info.url ?? '')
    if (isHttp(url)) {
      void this.redirectPopup(targetId, url)
      return
    }
    if (!this.popups.has(targetId)) {
      this.popups.set(
        targetId,
        setTimeout(() => {
          this.popups.delete(targetId)
          void this.conn?.send('Target.closeTarget', { targetId }).catch(() => {})
        }, 5000)
      )
    }
  }

  private forgetPopup(targetId: string): void {
    const timer = this.popups.get(targetId)
    if (timer) clearTimeout(timer)
    this.popups.delete(targetId)
  }

  private async redirectPopup(targetId: string, url: string): Promise<void> {
    this.forgetPopup(targetId)
    await this.conn?.send('Target.closeTarget', { targetId }).catch(() => {})
    if (hostAllowed(url)) await this.navigate(url).catch(() => {})
    else this.orca.panels.post('reader.external', { url })
  }

  // ───────── 主题与设置 ─────────

  /** 深色：开浏览器自带的“强制深色”（微信读书首页/书架不跟随系统深色，只有它有效）。浅色：清除覆盖。 */
  private async applyTheme(): Promise<void> {
    if (!this.isRunning()) return
    try {
      await this.send('Emulation.setAutoDarkModeOverride', this.pageTheme === 'dark' ? { enabled: true } : {})
    } catch (error) {
      this.orca.log(`设置页面主题失败：${errorText(error)}`)
    }
  }

  /** 设置被修改后立刻生效，不用重启浏览器。 */
  async refreshSettings(): Promise<void> {
    const settings = await this.readSettings()
    const qualityChanged = settings.frameQuality !== this.configuredQuality
    this.configuredQuality = settings.frameQuality
    if (qualityChanged) this.resetCaptureQuality()
    this.maxFps = settings.maxFps
    this.idleMs = settings.idleStopMinutes * 60_000
    const themeChanged = settings.pageTheme !== this.pageTheme
    this.pageTheme = settings.pageTheme
    if (!this.isRunning()) return
    if (themeChanged) await this.applyTheme()
    if (qualityChanged && !this.state.hidden) await this.startCast().catch(() => {})
  }

  // ───────── 画面 ─────────

  private cleanView(view: Viewport): Viewport {
    return {
      w: Math.round(clamp(num(view.w, 480), 240, 2000)),
      h: Math.round(clamp(num(view.h, 800), 240, 3000)),
      // 不能取整：画面像素数和屏幕物理像素对不上，文字就会被重采样而发虚。
      dpr: clamp(Math.round(num(view.dpr, 1) * 100) / 100, 1, 3)
    }
  }

  private resetCaptureQuality(): void {
    this.quality = this.configuredQuality
    this.captureScale = 1
  }

  private async applyViewport(restart = true): Promise<void> {
    this.castRevision++
    this.resetCaptureQuality()
    const view = this.view
    const connection = this.conn
    this.viewportChanges++
    try {
      // 截图完成时 Chromium 可能恢复旧视口。先等正在处理的那一帧结束，再改尺寸。
      await this.activeCapture
      if (connection !== this.conn || view !== this.view) return
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: view.w, height: view.h, deviceScaleFactor: view.dpr, mobile: false
      })
    } finally {
      this.viewportChanges--
    }
    if (restart && !this.state.hidden) await this.startCast()
  }

  /**
   * 浏览器的 screencast 不理会模拟的设备缩放倍率，出来的画面永远是 1 倍大小，放大显示就发虚。
   * 所以只把它当作“画面变了”的信号（缩得很小、画质很低，开销可忽略），
   * 真正显示的画面用 Page.captureScreenshot 取，它按模拟倍率输出真实像素。
   */
  private startCast(): Promise<void> {
    // 排队执行：打开页面和调整尺寸可能同时要求重启录屏，交错的 stop/start 会报 “already active”。
    const run = this.castChain.then(() => this.doStartCast())
    this.castChain = run.catch(() => {})
    return run
  }

  private async doStartCast(): Promise<void> {
    if (!this.isRunning() || this.state.hidden) return
    const revision = this.castRevision
    await this.send('Page.stopScreencast').catch(() => {})
    if (revision !== this.castRevision) return
    // Page.navigate 已返回时，新渲染进程仍可能在接管标签页。只重试这个短暂状态。
    for (let attempt = 0; revision === this.castRevision; attempt++) {
      try {
        await this.send('Page.startScreencast', { format: 'jpeg', quality: 20, maxWidth: 96, maxHeight: 96, everyNthFrame: 1 })
        break
      } catch (error) {
        if (/already active/i.test(errorText(error))) break
        if (!/not attached to an active page/i.test(errorText(error)) || attempt >= 5) throw error
        await sleep(80 * 2 ** attempt)
      }
    }
    if (revision !== this.castRevision) return
    this.captureFailures = 0
    this.lastFrameData = ''
    this.duplicateFrames = 0
    this.dirty = true
    this.scheduleCapture()
  }

  private stopCast(): void {
    this.castRevision++
    this.inputRevision++
    if (this.frameTimer) clearTimeout(this.frameTimer)
    this.frameTimer = undefined
    this.lastFrameData = ''
    this.duplicateFrames = 0
    this.dirty = false
    if (this.isRunning()) void this.send('Page.stopScreencast').catch(() => {})
  }

  private onFrame(params: any): void {
    // 先确认，浏览器才会继续送下一帧。
    void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    if (this.state.hidden || this.state.status === 'error') return
    this.dirty = true
    this.scheduleCapture()
  }

  // 按两次取帧的开始时间限速，避免每帧在 125ms 间隔之外再多等一次截图耗时。
  private captureDelay(now: number): number {
    const interval = 1000 / this.maxFps
    const backoff = this.duplicateFrames >= 3 ? 400 : 0
    return Math.max(0, this.captureStartedAt + Math.max(interval, backoff) - now)
  }

  private wakeCapture(): void {
    if (this.state.hidden || !this.isRunning() || this.state.status !== 'ready') return
    if (this.duplicateFrames >= 3) {
      clearTimeout(this.frameTimer)
      this.frameTimer = undefined
    }
    this.duplicateFrames = 0
    this.dirty = true
    this.scheduleCapture()
  }

  private scheduleCapture(): void {
    if (this.viewportChanges || this.frameTimer || this.capturing || !this.dirty) return
    const wait = this.captureDelay(Date.now())
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined
      if (this.viewportChanges) return
      this.activeCapture = this.capture().finally(() => { this.activeCapture = undefined })
    }, wait)
  }

  /** 每 10 秒记一条：这段时间取了多少帧、平均每帧耗时和大小（只在有画面更新时）。 */
  private recordStat(ms: number, bytes: number): void {
    const now = Date.now()
    // 中间隔了很久没有画面更新（在看书没翻页）就重新计时，否则帧率会被算低。
    if (!this.statSince || now - this.lastStatAt > 3000) {
      this.statSince = now
      this.statFrames = 0
      this.statMs = 0
      this.statBytes = 0
    }
    this.lastStatAt = now
    this.statFrames++
    this.statMs += ms
    this.statBytes += bytes
    if (now - this.statSince < 10_000) return
    const seconds = (now - this.statSince) / 1000
    this.orca.log(
      `画面统计：${(this.statFrames / seconds).toFixed(1)} 帧/秒，取一帧平均 ${Math.round(this.statMs / this.statFrames)}ms，` +
        `平均 ${Math.round(this.statBytes / this.statFrames / 1024)}KB`
    )
    this.statSince = now
    this.statFrames = 0
    this.statMs = 0
    this.statBytes = 0
  }

  private async capture(): Promise<void> {
    if (!this.dirty || this.capturing || this.state.hidden || !this.isRunning()) return
    this.dirty = false
    this.capturing = true
    const startedAt = Date.now()
    this.captureStartedAt = startedAt
    const revision = this.castRevision
    try {
      const scale = this.captureScale
      const { w, h } = this.view
      // 只缩小传输图像，保留网页 CSS 尺寸和输入坐标。clip 相对文档，须带上滚动偏移。
      const options: Record<string, unknown> = { format: 'jpeg', quality: this.quality, fromSurface: true }
      if (scale < 1) {
        const { cssVisualViewport } = await this.send('Page.getLayoutMetrics')
        if (revision !== this.castRevision) return
        options.clip = { x: cssVisualViewport.pageX, y: cssVisualViewport.pageY, width: w, height: h, scale }
      }
      const shot = await this.send('Page.captureScreenshot', options, 4000)
      if (revision !== this.castRevision) return
      const data = String(shot.data ?? '')
      this.recordStat(Date.now() - startedAt, data.length)
      if (this.state.hidden) return
      if (!data) throw new Error('浏览器返回了空画面')
      if (data.length > MAX_FRAME_B64) {
        // 单条消息有大小上限：画面太大发不出去时降一档画质，马上重取。
        if (this.quality > 40) {
          this.quality = Math.max(40, this.quality - 10)
          this.orca.log(`画面过大，画质降到 ${this.quality}`)
        } else if (scale > 0.0625) {
          this.captureScale = Math.max(0.0625, scale * Math.min(0.75, Math.sqrt(MAX_FRAME_B64 / data.length) * 0.85))
        } else {
          throw new Error('画面过大，请缩小侧栏后重试')
        }
        this.dirty = true
        return
      }
      this.captureFailures = 0
      // 静态正文上的网页动画有时反复触发相同截图。相同帧无需再传输、解码、重绘。
      const now = Date.now()
      this.duplicateFrames = data === this.lastFrameData ? this.duplicateFrames + 1 : 0
      if (this.duplicateFrames && now - this.lastPostedAt < 1500) return
      this.orca.panels.post('reader.frame', { seq: ++this.seq, data, w, h })
      this.lastFrameData = data
      this.lastPostedAt = now
      const size = jpegSize(data)
      if (size !== this.lastLoggedSize) {
        this.lastLoggedSize = size
        this.orca.log(`画面 ${size} 像素（面板 ${this.view.w}x${this.view.h} @${this.view.dpr}x，质量 ${this.quality}，${Math.round(data.length / 1024)}KB）`)
      }
    } catch (error) {
      if (revision !== this.castRevision) return
      this.orca.log(`取画面失败：${errorText(error)}`)
      if (++this.captureFailures < 3) {
        this.dirty = true
      } else {
        this.stopCast()
        this.setState({ status: 'error', message: '浏览器未能返回画面，请重试或缩小侧栏。' })
      }
    } finally {
      this.capturing = false
      if (this.dirty) this.scheduleCapture()
    }
  }

  // ───────── 输入 ─────────

  /** 仅检查可见命中节点是否为网页翻页控件或其子节点，不访问正文或注入脚本。 */
  private async pagerKey(x: number, y: number): Promise<'ArrowLeft' | 'ArrowRight' | undefined> {
    const { root } = await this.send('DOM.getDocument', { depth: 0 }, 500)
    const find = (suffix: string) => {
      const button = '.renderTarget_pager .renderTarget_pager_button' + suffix
      return this.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: button + ', ' + button + ' *' }, 500)
    }
    const [prev, next] = await Promise.all([find(':not(.renderTarget_pager_button_right)'), find('.renderTarget_pager_button_right')])
    if (!prev.nodeIds.length && !next.nodeIds.length) return
    // 浮层遮住按钮时，实际点击命中的是浮层，不能在它后面翻页。
    const { nodeId } = await this.send('DOM.getNodeForLocation', { x, y }, 500)
    if (next.nodeIds.includes(nodeId)) return 'ArrowRight'
    if (prev.nodeIds.includes(nodeId)) return 'ArrowLeft'
  }

  private async tap(event: Extract<InputEvent, { t: 'tap' }>): Promise<void> {
    const { x, y, w, h } = event
    const revision = this.inputRevision
    const url = this.state.url
    if (w !== this.view.w || h !== this.view.h || this.viewportChanges || !/^https:\/\/weread\.qq\.com\/web\/reader\//.test(url)) return
    const key = await this.pagerKey(x, y).catch(() => undefined)
    if (this.state.hidden || this.inputRevision !== revision || url !== this.state.url ||
        w !== this.view.w || h !== this.view.h || this.viewportChanges) return
    if (key) {
      const vk = key === 'ArrowLeft' ? 37 : 39
      await this.dispatch({ t: 'key', key, code: key, vk, down: true, mods: 0 })
      if (this.inputRevision === revision) await this.dispatch({ t: 'key', key, code: key, vk, down: false, mods: 0 })
      return
    }
    // 网页结构变化或不支持节点查询时，保留同点按下和释放的单击语义。
    const mouse = { t: 'mouse', x, y, button: 0, clicks: 1, mods: 0 } as const
    await this.dispatch({ ...mouse, type: 'down', buttons: 1 })
    if (this.inputRevision === revision) await this.dispatch({ ...mouse, type: 'up', buttons: 0 })
  }

  private async dispatch(event: InputEvent): Promise<void> {
    switch (event.t) {
      case 'tap':
        return this.tap(event)
      case 'mouse': {
        const names = ['left', 'middle', 'right']
        await this.send('Input.dispatchMouseEvent', {
          type: event.type === 'down' ? 'mousePressed' : event.type === 'up' ? 'mouseReleased' : 'mouseMoved',
          x: event.x,
          y: event.y,
          button: event.type === 'move' && event.buttons === 0 ? 'none' : (names[event.button] ?? 'left'),
          buttons: event.buttons,
          clickCount: event.clicks,
          modifiers: event.mods
        })
        return
      }
      case 'wheel':
        await this.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: event.x,
          y: event.y,
          deltaX: event.dx,
          deltaY: event.dy
        })
        return
      case 'key':
        await this.send('Input.dispatchKeyEvent', {
          type: event.down ? (event.text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
          key: event.key,
          code: event.code,
          windowsVirtualKeyCode: event.vk,
          nativeVirtualKeyCode: event.vk,
          modifiers: event.mods,
          ...(event.text ? { text: event.text, unmodifiedText: event.text } : {})
        })
        return
      case 'text':
        if (event.text) await this.send('Input.insertText', { text: event.text })
        return
    }
  }

  // ───────── 导航 ─────────

  private async startUrl(): Promise<string> {
    const saved = await this.orca.storage.get(LAST_URL_KEY).catch(() => null)
    // 第一次用时打开首页：窄屏下未登录的书架页没有登录入口，首页有。
    return typeof saved === 'string' && hostAllowed(saved) ? saved : HOME_URL
  }

  private async navigate(url: string): Promise<void> {
    if (!hostAllowed(url)) throw new Error('只能打开微信读书的地址')
    const result = await this.send('Page.navigate', { url })
    if (result?.errorText && result.errorText !== 'net::ERR_ABORTED') {
      throw new Error(`无法连接微信读书，请检查网络后重试（${result.errorText}）`)
    }
  }

  private async stepHistory(delta: number): Promise<void> {
    const history = await this.send('Page.getNavigationHistory')
    const entry = history.entries?.[history.currentIndex + delta]
    if (entry) await this.send('Page.navigateToHistoryEntry', { entryId: entry.id })
  }

  private async saveLastUrl(url: string): Promise<void> {
    if (url === this.lastSavedUrl) return
    this.lastSavedUrl = url
    await this.orca.storage.set(LAST_URL_KEY, url).catch(() => {})
  }

  // ───────── 状态与设置 ─────────

  private send<T = any>(method: string, params: object = {}, timeoutMs?: number): Promise<T> {
    const conn = this.conn
    if (!conn || conn.closed || !this.sid) return Promise.reject(new Error('后台浏览器没有在运行'))
    return conn.send<T>(method, params, this.sid, timeoutMs)
  }

  private async readSettings() {
    const all = await this.orca.settings.get()
    return {
      browserPath: typeof all.browserPath === 'string' ? all.browserPath.trim() : '',
      frameQuality: clamp(num(all.frameQuality, 90), 40, 95),
      maxFps: clamp(num(all.maxFps, 8), 2, 15),
      idleStopMinutes: clamp(num(all.idleStopMinutes, 10), 1, 120),
      pageTheme: (all.pageTheme === 'light' ? 'light' : 'dark') as 'dark' | 'light'
    }
  }

  private setState(patch: Partial<ReaderState>): void {
    const merged: ReaderState = { ...this.state, ...patch }
    if (merged.status === 'ready') delete merged.message
    // 状态会作为请求结果和面板事件发出去，只能是纯 JSON：去掉 undefined 字段。
    this.state = JSON.parse(JSON.stringify(merged))
    this.orca.panels.post('reader.state', this.state)
    this.updateStatusBar()
  }

  private updateStatusBar(): void {
    const { status, hidden, title } = this.state
    let text = '—'
    if (!hidden && status === 'ready' && title) text = title.length > 14 ? `${title.slice(0, 14)}…` : title
    if (text === this.statusBarText) return
    this.statusBarText = text
    this.orca.host.call('statusBar.update', { id: 'progress', text }).catch(() => {})
  }
}
