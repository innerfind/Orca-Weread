// 面板 <-> worker 的通信约定，两边共用。
export {}

export type ReaderStatus = 'stopped' | 'starting' | 'ready' | 'error'

export type ReaderState = {
  status: ReaderStatus
  /** 当前页面地址（空串表示还没打开）。 */
  url: string
  /** 页面标题（已去掉“- 微信读书”后缀）。 */
  title: string
  /** 老板键是否开启。 */
  hidden: boolean
  /** stopped / error 时给人看的原因。 */
  message?: string
}

export type InputEvent =
  /** 阅读器单击。worker 先检查是否点中网页翻页按钮，避免把它发成文字拖选。 */
  | { t: 'tap'; x: number; y: number; w: number; h: number }
  | { t: 'mouse'; type: 'down' | 'up' | 'move'; x: number; y: number; button: number; buttons: number; clicks: number; mods: number }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { t: 'key'; down: boolean; key: string; code: string; vk: number; mods: number; text?: string }
  | { t: 'text'; text: string }

export type ReaderNav = { action: 'back' | 'forward' | 'reload' | 'home' | 'shelf' | 'url'; url?: string }

export type Viewport = { w: number; h: number; dpr: number }

declare module 'orca' {
  interface PluginRequests {
    /** 面板显示时调用：启动（或复用）后台浏览器，设置视口并强制推一帧。 */
    'reader.open': { input: Viewport & { url?: string }; output: ReaderState }
    'reader.status': { output: ReaderState }
    'reader.resize': { input: Viewport; output: null }
    'reader.input': { input: { events: InputEvent[] }; output: null }
    'reader.nav': { input: ReaderNav; output: ReaderState }
    'reader.close': { output: ReaderState }
    /** 面板里按 Esc 时调用；全局快捷键走命令 weread.boss。 */
    'boss.set': { input: { hidden: boolean }; output: ReaderState }
  }
  interface PluginPanelEvents {
    /** 一帧画面：JPEG 的 base64，w/h 是 CSS 像素尺寸。 */
    'reader.frame': { seq: number; data: string; w: number; h: number }
    'reader.state': ReaderState
    /** 页面想跳到非微信读书的地址，交给用户决定要不要用系统浏览器打开。 */
    'reader.external': { url: string }
  }
}
