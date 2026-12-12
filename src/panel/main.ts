// 面板：把 worker 推来的画面画出来，把键鼠和输入法转回去，管老板键。
// 面板是断网的沙箱，所有联网和浏览器控制都在 worker 里。
import { startBoss } from './boss'
import type { BossStyle } from './boss'
import type { InputEvent as Input, ReaderState } from '../protocol'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

const bar = $('bar')
const stage = $('stage')
const canvas = $<HTMLCanvasElement>('screen')
const ime = $<HTMLTextAreaElement>('ime')
const overlay = $('overlay')
const overlayTitle = $('overlay-title')
const overlayMsg = $('overlay-msg')
const overlayBtn = $<HTMLButtonElement>('overlay-btn')
const overlayHome = $<HTMLButtonElement>('overlay-home')
const footer = $('reader-footer')
const exitFocus = $('exit-focus')
const notice = $('notice')
const noticeText = $('notice-text')
const bossLayer = $('boss')
const bossText = $('boss-text')
const ctx = canvas.getContext('2d')!
const clickFeedback = $('click-feedback')
const pagePrev = $<HTMLButtonElement>('page-prev')
const pageNext = $<HTMLButtonElement>('page-next')
const readingStatus = $('reading-status')
const readingLabel = $('reading-label')
const readingHint = $('reading-hint')
const toolbarButtons = [...bar.querySelectorAll<HTMLButtonElement>('button[data-act]')]
const busyButtons = new Set<HTMLButtonElement>()
let pageTurning = false
let uiRevision = 0
let feedbackTimer: ReturnType<typeof setTimeout> | undefined

let state: ReaderState = { status: 'stopped', url: '', title: '', hidden: false }
let view = { w: 0, h: 0, dpr: 1 }
let opened = false
let bossShown = false
let stopBossFeed: () => void = () => {}
let bossStyle: BossStyle = 'code'
let pendingExternal = ''
let focused = false
let hasFrame = false
let frameRevision = 0
let frameWaitTimer: number | undefined
let bossIntent: boolean | undefined
let bossRevision = 0
let popup: HTMLElement | null = null

function closePopup(): void {
  if (!popup) return
  const button = bar.querySelector<HTMLButtonElement>(`[aria-controls="${popup.id}"]`)!
  popup.hidden = true
  popup = null
  button.setAttribute('aria-expanded', 'false')
}

function togglePopup(button: HTMLButtonElement): void {
  const target = $(button.getAttribute('aria-controls')!)
  const show = target !== popup
  closePopup()
  if (!show) return
  popup = target
  popup.hidden = false
  button.setAttribute('aria-expanded', 'true')
  popup.querySelector<HTMLElement>('button:not(:disabled), input')?.focus()
}

document.addEventListener('pointerdown', e => {
  const target = e.target as Element
  if (!target.closest('.popover, [aria-controls]')) closePopup()
})
document.addEventListener('focusin', e => {
  if (popup && !(e.target as Element).closest('.popover, [aria-controls]')) closePopup()
})

function setFocusMode(active: boolean): void {
  closePopup()
  focused = active
  bar.hidden = active
  exitFocus.hidden = !active
  footer.hidden = active || state.status !== 'ready'
  if (!bossShown && state.status === 'ready') ime.focus()
}
exitFocus.addEventListener('click', () => setFocusMode(false))

function call(name: string, input?: unknown, timeoutMs = 30_000): Promise<any> {
  return (orca.plugin as any).request(name, input, { timeoutMs })
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ───────── 状态与覆盖层 ─────────

function applyState(next: ReaderState): void {
  if (bossIntent !== undefined) next = { ...next, hidden: bossIntent }
  if (next.url !== state.url || next.status !== state.status) {
    uiRevision++
    clearFeedback()
  }
  state = next
  if (next.status !== 'ready') {
    if (focused) setFocusMode(false)
    discardFrame()
    discardInput()
    notice.hidden = true
  }
  renderControls()
  if (next.hidden !== bossShown) setBossLocal(next.hidden)
  switch (next.status) {
    case 'ready':
      if (hasFrame) overlay.hidden = true
      else waitForFrame()
      break
    case 'starting':
      showOverlay('正在连接微信读书', '首次启动浏览器可能需要几秒钟。', '')
      break
    case 'stopped':
      showOverlay('阅读已暂停', next.message || '后台浏览器已关闭。', '重新打开')
      break
    case 'error':
      showOverlay('暂时无法打开微信读书', next.message || '请检查网络和浏览器路径。', '重试')
      break
  }
}

function waitForFrame(): void {
  if (bossShown || frameWaitTimer !== undefined) return
  showOverlay('正在载入页面', '等待微信读书返回画面…', '')
  frameWaitTimer = window.setTimeout(() => {
    frameWaitTimer = undefined
    if (!hasFrame && !bossShown && state.status === 'ready') {
      showOverlay('还没有收到画面', '可以重试连接，或在更多操作里关闭后台浏览器后重开。', '重试')
    }
  }, 12_000)
}

function showOverlay(title: string, message: string, button: string): void {
  overlay.hidden = false
  overlay.dataset.mode = button ? state.status : 'loading'
  overlayHome.hidden = !button || !state.url || pageSection() === 'home'
  overlayTitle.textContent = title
  overlayMsg.textContent = message
  overlayBtn.hidden = !button
  overlayBtn.textContent = button
}

// ───────── 本地控件与操作反馈 ─────────

function pageSection(): 'home' | 'shelf' | 'reader' | '' {
  try {
    const url = new URL(state.url)
    if (url.hostname !== 'weread.qq.com') return ''
    if (/^\/web\/reader\/[^/]+/.test(url.pathname)) return 'reader'
    if (/^\/web\/shelf\/?$/.test(url.pathname)) return 'shelf'
    if (url.pathname === '/') return 'home'
  } catch { /* 还没有地址 */ }
  return ''
}

function clearFeedback(): void {
  clearTimeout(feedbackTimer)
  feedbackTimer = undefined
  delete readingStatus.dataset.feedback
}

function renderControls(): void {
  const ready = state.status === 'ready' && !bossShown
  const section = pageSection()
  footer.hidden = focused || state.status !== 'ready'
  footer.classList.toggle('compact', section !== 'reader')
  footer.setAttribute('aria-label', section === 'reader' ? '翻页控制' : '浏览状态')
  pagePrev.disabled = pageNext.disabled = !ready || section !== 'reader' || pageTurning
  for (const button of toolbarButtons) {
    const action = button.dataset.act
    const enabled = action === 'boss' || action === 'display' || action === 'more' ||
      (action === 'external' ? Boolean(state.url) : action === 'stop' ? ready || state.status === 'error' : ready)
    button.disabled = !enabled || busyButtons.has(button)
    if ((action === 'home' || action === 'shelf') && action === section) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  if (readingStatus.dataset.feedback) return
  const title = state.title && state.title !== '微信读书' ? state.title : '阅读中'
  readingLabel.textContent = state.status !== 'ready' ? '尚未开始' : section === 'reader' ? title
    : section === 'shelf' ? '我的书架' : section === 'home' ? '首页' : '微信读书'
  readingHint.textContent = section === 'reader' ? '← → 翻页 · Esc 伪装' : section === 'home' ? '首次使用请点击网页「登录」' : '选择一本书开始阅读'
  readingLabel.title = readingLabel.textContent
  readingHint.title = readingHint.textContent
}

function feedback(kind: 'sending' | 'sent' | 'error', label: string, hint: string): void {
  clearFeedback()
  readingStatus.dataset.feedback = kind
  readingLabel.textContent = label
  readingLabel.title = label
  readingHint.textContent = hint
  readingHint.title = hint
  if (kind !== 'sending') feedbackTimer = setTimeout(() => { clearFeedback(); renderControls() }, kind === 'error' ? 5000 : 1600)
}

function setBusy(button: HTMLButtonElement, busy: boolean): void {
  if (busy) busyButtons.add(button)
  else busyButtons.delete(button)
  button.classList.toggle('is-busy', busy)
  button.setAttribute('aria-busy', String(busy))
}

function showNotice(message: string, url = ''): void {
  pendingExternal = url
  noticeText.textContent = message
  $('notice-open').hidden = !url
  notice.hidden = false
}

async function turnPage(direction: 'prev' | 'next', keyboard = false): Promise<void> {
  if (pageTurning || bossShown || state.status !== 'ready' || pageSection() !== 'reader') return
  const button = direction === 'prev' ? pagePrev : pageNext
  const focusedAtStart = document.activeElement
  const key = direction === 'prev' ? 'ArrowLeft' : 'ArrowRight'
  const revision = uiRevision
  pageTurning = true
  setBusy(button, true)
  feedback('sending', '正在发送翻页操作', direction === 'prev' ? '上一页' : '下一页')
  renderControls()
  try {
    // 先发完已有的鼠标/键盘事件，再发一组完整按键；不读取或操作远端网页 DOM。
    // 经过画布再点击底栏时，尚未发送的悬停对翻页没有意义。
    const last = queue.at(-1)
    if (last?.t === 'mouse' && last.type === 'move' && !last.buttons) queue.pop()
    if (queue.length) await flush()
    if (revision !== uiRevision || bossShown) return
    await call('reader.input', { events: [
      { t: 'key', down: true, key, code: key, vk: direction === 'prev' ? 37 : 39, mods: 0 },
      { t: 'key', down: false, key, code: key, vk: direction === 'prev' ? 37 : 39, mods: 0 }
    ] }, 10_000)
    // 接口回包只能说明输入已发送，不能证明网页已翻页（可能有登录/购买弹窗）。
    if (uiRevision === revision && !bossShown) feedback('sent', '已发送翻页操作', direction === 'prev' ? '上一页 · ←' : '下一页 · →')
  } catch (error) {
    if (uiRevision === revision && !bossShown) feedback('error', '翻页操作未发送', errorText(error))
  } finally {
    pageTurning = false
    setBusy(button, false)
    renderControls()
    // 鼠标翻页后仍可直接按方向键；键盘激活时保留按钮焦点。
    // 用户已点到别处或开启伪装页时不抢回焦点。
    if (uiRevision === revision && !bossShown && !button.disabled &&
        (document.activeElement === document.body || document.activeElement === button ||
         (document.activeElement === focusedAtStart && footer.contains(focusedAtStart)))) {
      if (keyboard) button.focus()
      else ime.focus()
    }
  }
}

let lastPageClick = -Infinity
for (const button of [pagePrev, pageNext]) {
  button.addEventListener('click', e => {
    if (e.detail > 1 && e.timeStamp - lastPageClick < 180) return
    lastPageClick = e.timeStamp
    void turnPage(button === pagePrev ? 'prev' : 'next', e.detail === 0)
  })
}
footer.addEventListener('keydown', e => {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  if (!e.repeat) void turnPage(e.key === 'ArrowLeft' ? 'prev' : 'next', true)
})

// ───────── 画面 ─────────

type Frame = { seq: number; data: string; w: number; h: number }
let pendingFrame: Frame | null = null
let decoding = false
let paintedView = { w: 0, h: 0 }

function discardFrame(): void {
  frameRevision++
  window.clearTimeout(frameWaitTimer)
  frameWaitTimer = undefined
  hasFrame = false
  pendingFrame = null
  ctx.clearRect(0, 0, canvas.width, canvas.height)
}

function decode(base64: string): Promise<ImageBitmap> {
  const native = (Uint8Array as typeof Uint8Array & { fromBase64?(s: string): Uint8Array<ArrayBuffer> }).fromBase64
  if (native) return createImageBitmap(new Blob([native(base64)], { type: 'image/jpeg' }))
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
}

async function drain(): Promise<void> {
  decoding = true
  while (pendingFrame) {
    const frame = pendingFrame
    pendingFrame = null
    if (bossShown) continue
    const revision = frameRevision
    try {
      const bitmap = await decode(frame.data)
      if (revision !== frameRevision || bossShown) { bitmap.close(); continue }
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width
        canvas.height = bitmap.height
      }
      // 让画布的每个像素正好对应屏幕的一个物理像素（1:1 显示，不缩放才不发虚）。
      // 帧的尺寸和面板当前缩放倍率对不上时（刚拖动/缩放窗口），退回按 CSS 尺寸显示。
      const dpr = window.devicePixelRatio || 1
      const snapped = Math.abs(bitmap.width / dpr - frame.w) < 2 && Math.abs(bitmap.height / dpr - frame.h) < 2
      canvas.style.width = `${snapped ? bitmap.width / dpr : frame.w}px`
      canvas.style.height = `${snapped ? bitmap.height / dpr : frame.h}px`
      ctx.drawImage(bitmap, 0, 0)
      paintedView = { w: frame.w, h: frame.h }
      bitmap.close()
      hasFrame = true
      window.clearTimeout(frameWaitTimer)
      frameWaitTimer = undefined
      if (state.status === 'ready') overlay.hidden = true
    } catch {
      /* 丢掉坏帧，等下一帧 */
    }
  }
  decoding = false
}

orca.plugin.on('reader.frame', (frame: Frame) => {
  if (bossShown || state.status !== 'ready') return
  pendingFrame = frame
  if (!decoding) void drain()
})
orca.plugin.on('reader.state', (next: ReaderState) => {
  applyState(next)
  // worker 被重启时会通知“已停止”且没有原因（不是用户关的、也不是闲置关的）：自动重新打开。
  if (next.status === 'stopped' && !next.message && opened) void open()
})
orca.plugin.on('reader.external', ({ url }: { url: string }) => {
  showNotice(`页面想打开外部链接：${url}`, url)
})

// ───────── 输入 ─────────

const queue: Input[] = []
type MouseInput = Extract<Input, { t: 'mouse' }>
type PendingPress = { id: number; down: MouseInput; drag: boolean; view: typeof paintedView }
let press: PendingPress | undefined
let flushTimer: number | undefined
let lastMove = 0

function discardInput(): void {
  press = undefined
  queue.length = 0
  window.clearTimeout(flushTimer)
  flushTimer = undefined
  ime.value = ''
  clickFeedback.classList.remove('pulse')
}

function push(event: Input): void {
  if (bossShown || state.status !== 'ready') return
  const last = queue[queue.length - 1]
  if (event.t === 'mouse' && event.type === 'move' && last?.t === 'mouse' && last.type === 'move') {
    queue[queue.length - 1] = event
  } else if (event.t === 'wheel' && last?.t === 'wheel') {
    last.dx += event.dx
    last.dy += event.dy
    last.x = event.x
    last.y = event.y
  } else {
    queue.push(event)
  }
  if (flushTimer === undefined) flushTimer = window.setTimeout(flush, 16)
}

async function flush(): Promise<void> {
  window.clearTimeout(flushTimer)
  flushTimer = undefined
  if (!queue.length) return
  // JSON 往返一次，去掉 undefined 字段（Orca 只收纯 JSON）。
  const events = JSON.parse(JSON.stringify(queue.splice(0)))
  try {
    await call('reader.input', { events }, 10_000)
  } catch {
    /* 浏览器没在运行时的输入直接丢掉 */
  }
}

const modsOf = (e: KeyboardEvent | MouseEvent) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

function pointOf(e: MouseEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect()
  return {
    x: Math.round((e.clientX - rect.left) * paintedView.w / rect.width),
    y: Math.round((e.clientY - rect.top) * paintedView.h / rect.height)
  }
}

let lastDown = { at: 0, x: 0, y: 0, clicks: 0 }

canvas.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || !hasFrame || bossShown || state.status !== 'ready') return
  canvas.setPointerCapture(e.pointerId)
  ime.focus()
  const point = pointOf(e)
  const quick = e.timeStamp - lastDown.at < 450 && Math.abs(point.x - lastDown.x) < 6 && Math.abs(point.y - lastDown.y) < 6
  const clicks = quick ? lastDown.clicks + 1 : 1
  lastDown = { at: e.timeStamp, ...point, clicks }
  const down: MouseInput = { t: 'mouse', type: 'down', ...point, button: e.button, buttons: e.buttons, clicks, mods: modsOf(e) }
  const defer = e.button === 0 && !down.mods && pageSection() === 'reader'
  if (defer) down.clicks = 1
  press = { id: e.pointerId, down, drag: !defer, view: paintedView }
  if (!defer) push(down)
  e.preventDefault()
})

canvas.addEventListener('pointerup', (e) => {
  if (!press || press.id !== e.pointerId) return
  const { down, drag, view } = press
  press = undefined
  const point = pointOf(e)
  if (!drag) {
    // 单击只发一次，定在按下位置。防止松手时偏移几像素触发网页的选字逻辑。
    push({ t: 'tap', x: down.x, y: down.y, ...view })
  } else {
    push({ t: 'mouse', type: 'up', ...point, button: e.button, buttons: e.buttons, clicks: down.clicks, mods: modsOf(e) })
  }
  void flush()
  if (e.button === 0 && !bossShown && state.status === 'ready' && Math.hypot(point.x - lastDown.x, point.y - lastDown.y) < 8) {
    clickFeedback.style.left = `${point.x}px`
    clickFeedback.style.top = `${point.y}px`
    clickFeedback.classList.remove('pulse')
    void clickFeedback.offsetWidth
    clickFeedback.classList.add('pulse')
  }
  e.preventDefault()
})

canvas.addEventListener('pointermove', (e) => {
  if (!e.isPrimary || (e.buttons && press?.id !== e.pointerId)) return
  const point = pointOf(e)
  if (press && !press.drag) {
    if (Math.hypot(point.x - press.down.x, point.y - press.down.y) < 8) return
    press.drag = true
    push(press.down)
  }
  const now = performance.now()
  if (e.buttons === 0 && now - lastMove < 60) return
  lastMove = now
  push({ t: 'mouse', type: 'move', ...point, button: 0, buttons: e.buttons, clicks: 0, mods: modsOf(e) })
})

function cancelPress(): void {
  if (!press) return
  const { drag, down } = press
  press = undefined
  if (!drag) return
  push({ ...down, type: 'up', buttons: 0, clicks: 0 })
  void flush()
}
canvas.addEventListener('lostpointercapture', cancelPress)
canvas.addEventListener('pointercancel', cancelPress)
window.addEventListener('blur', cancelPress)

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? view.h : 1
    push({ t: 'wheel', ...pointOf(e), dx: e.deltaX * k, dy: e.deltaY * k })
  },
  { passive: false }
)

canvas.addEventListener('contextmenu', (e) => e.preventDefault())

// 特殊键直接转发；能打出字的键走输入框的 input 事件，这样中文输入法也能用。
const VK: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46
}

function keyText(key: string): string | undefined {
  if (key === ' ') return ' '
  if (key === 'Enter') return '\r'
  return undefined
}

ime.addEventListener('keydown', (e) => {
  if (e.isComposing || e.key === 'Process') return
  // 留出 Shift+Tab 回到本地工具栏，避免键盘用户被困在远端网页中。
  if (e.key === 'Tab' && e.shiftKey) return
  const vk = VK[e.key]
  if (vk === undefined || e.ctrlKey || e.metaKey) return
  e.preventDefault()
  push({ t: 'key', down: true, key: e.key, code: e.code, vk, mods: modsOf(e), text: keyText(e.key) })
})

ime.addEventListener('keyup', (e) => {
  if (e.isComposing || e.key === 'Process') return
  if (e.key === 'Tab' && e.shiftKey) return
  const vk = VK[e.key]
  if (vk === undefined || e.ctrlKey || e.metaKey) return
  e.preventDefault()
  push({ t: 'key', down: false, key: e.key, code: e.code, vk, mods: modsOf(e) })
})

function flushIme(): void {
  const text = ime.value
  ime.value = ''
  if (text) push({ t: 'text', text })
}

ime.addEventListener('input', (e) => {
  if ((e as any).isComposing) return
  flushIme()
})
ime.addEventListener('compositionend', flushIme)

// ───────── 老板键 ─────────

function setBossLocal(hidden: boolean): void {
  uiRevision++
  clearFeedback()
  bossShown = hidden
  // 原生 inert 避免 Tab 焦点穿过伪装页，落到后面的阅读按钮。
  closePopup()
  for (const element of [bar, stage, notice, footer, exitFocus]) element.inert = hidden
  renderControls()
  stopBossFeed()
  stopBossFeed = () => {}
  if (hidden) {
    discardInput()
    discardFrame()
    stopBossFeed = startBoss(bossText, bossStyle)
    bossLayer.hidden = false
    bossLayer.focus()
  } else {
    if (!hasFrame && state.status === 'ready') waitForFrame()
    bossLayer.hidden = true
    bossText.textContent = ''
    if (state.status === 'ready') ime.focus()
    else overlayBtn.focus()
  }
}

function setBoss(hidden: boolean): void {
  const revision = ++bossRevision
  bossIntent = hidden
  setBossLocal(hidden)
  state = { ...state, hidden }
  call('boss.set', { hidden }, 10_000)
    .then(next => {
      if (revision !== bossRevision) return
      bossIntent = undefined
      applyState(next)
    })
    .catch(() => {
      if (revision !== bossRevision) return
      bossIntent = undefined
      if (!hidden) showNotice('无法恢复画面，请刷新或重新打开阅读面板。')
    })
}

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return
  const combo = e.ctrlKey && e.altKey && e.key.toLowerCase() === 'h'
  if (e.key === 'Escape' || combo) {
    e.preventDefault()
    if (!e.repeat) setBoss(!bossShown)
  } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyF' && !bossShown && state.status === 'ready') {
    e.preventDefault()
    if (!e.repeat) setFocusMode(!focused)
  }
})

// ───────── 工具栏 ─────────

bar.addEventListener('click', (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>('button[data-act]')
  if (!button || button.disabled) return
  const action = button.dataset.act
  if (action === 'display' || action === 'more') { togglePopup(button); return }
  closePopup()
  if (action === 'focus') { setFocusMode(true); return }
  if (action === 'boss') { setBoss(true); return }
  void toolbarAction(button, async () => {
    switch (action) {
      case 'back':
      case 'forward':
      case 'reload':
      case 'home':
      case 'shelf':
        uiRevision++
        clearFeedback()
        applyState(await call('reader.nav', { action }))
        break
      case 'external':
        if (!orca.shell) throw new Error('当前环境不支持打开系统浏览器')
        // 在用户点击调用栈内调用，保留 Orca 要求的用户手势。
        await orca.shell.openExternal(state.url)
        break
      case 'stop':
        applyState(await call('reader.close'))
        break
    }
  })
})

async function toolbarAction(button: HTMLButtonElement, action: () => Promise<void>): Promise<void> {
  setBusy(button, true)
  renderControls()
  try { await action() }
  catch (error) { showNotice(`操作失败：${errorText(error)}`) }
  finally { setBusy(button, false); renderControls() }
}

overlayBtn.addEventListener('click', () => void open())
overlayHome.addEventListener('click', () => void open('https://weread.qq.com/'))

$('notice-open').addEventListener('click', () => {
  if (pendingExternal) (orca as any).shell?.openExternal(pendingExternal).catch(() => {})
  notice.hidden = true
})
$('notice-dismiss').addEventListener('click', () => {
  notice.hidden = true
})

// ───────── 启动与尺寸 ─────────

function measure() {
  const rect = stage.getBoundingClientRect()
  return { w: Math.floor(rect.width), h: Math.floor(rect.height), dpr: Math.min(window.devicePixelRatio || 1, 3) }
}

async function open(url?: string): Promise<void> {
  view = measure()
  if (view.w < 50 || view.h < 50) return
  showOverlay('正在连接微信读书', '首次启动浏览器可能需要几秒钟。', '')
  try {
    // 参数必须是纯 JSON：没有 url 时不能带 undefined 字段。
    applyState(await call('reader.open', url ? { ...view, url } : { ...view }, 100_000))
  } catch (error) {
    applyState({ ...state, status: 'error', message: errorText(error) })
  }
}

let resizeTimer: number | undefined
new ResizeObserver(() => {
  window.clearTimeout(resizeTimer)
  resizeTimer = window.setTimeout(async () => {
    const next = measure()
    if (next.w < 50 || next.h < 50) return
    view = next
    if (!opened) {
      opened = true
      await open()
    } else if (state.status === 'ready') {
      call('reader.resize', next, 10_000).catch(() => {})
    }
  }, 180)
}).observe(stage)

// ───────── 设置 ─────────

const brightness = $<HTMLInputElement>('brightness')
const grayscale = $<HTMLInputElement>('grayscale')
const themes = [...document.querySelectorAll<HTMLButtonElement>('[data-theme]')]

function previewFilters(): void {
  $('brightness-value').textContent = `${brightness.value}%`
  canvas.style.filter = `brightness(${brightness.valueAsNumber / 100}) grayscale(${grayscale.checked ? 1 : 0})`
}

function selectTheme(theme: string): void {
  for (const button of themes) button.setAttribute('aria-pressed', String(button.dataset.theme === theme))
}

async function loadSettings(key?: string): Promise<void> {
  const all = (await orca.settings.get()) as Record<string, unknown>
  const style = all.bossStyle
  bossStyle = style === 'log' || style === 'blank' ? style : 'code'
  if (!key || key === 'brightness') brightness.valueAsNumber = typeof all.brightness === 'number' ? all.brightness : 100
  if (!key || key === 'grayscale') grayscale.checked = all.grayscale === true
  if (!key || key === 'pageTheme') selectTheme(all.pageTheme === 'light' ? 'light' : 'dark')
  previewFilters()
}

async function saveSetting(key: string, value: string | number | boolean): Promise<void> {
  try {
    await orca.settings.set(key, value)
  } catch {
    await loadSettings(key).catch(() => {})
    showNotice('外观设置保存失败，请在 Orca 插件设置中重试。')
  }
}

brightness.addEventListener('input', previewFilters)
brightness.addEventListener('change', () => void saveSetting('brightness', brightness.valueAsNumber))
grayscale.addEventListener('change', () => {
  previewFilters()
  void saveSetting('grayscale', grayscale.checked)
})
for (const button of themes) button.addEventListener('click', () => {
  selectTheme(button.dataset.theme!)
  void saveSetting('pageTheme', button.dataset.theme!)
})
$('reset-display').addEventListener('click', () => {
  brightness.valueAsNumber = 100
  grayscale.checked = false
  selectTheme('dark')
  previewFilters()
  void saveSetting('brightness', 100)
  void saveSetting('grayscale', false)
  void saveSetting('pageTheme', 'dark')
})

renderControls()
void loadSettings().catch(() => {})
orca.settings.onDidChange(({ key }) => void loadSettings(key).catch(() => {}))
void call('reader.status')
  .then((current: ReaderState) => {
    if (current.status !== 'stopped' || current.message) applyState(current)
  })
  .catch(() => {})
