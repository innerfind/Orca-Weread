// 极简 Chrome DevTools Protocol 客户端：Node 自带的 WebSocket，不需要任何依赖。
// 连的是浏览器级端点，页面用 Target.attachToTarget({ flatten: true }) 得到 sessionId 再发命令。

export type CdpEvent = { method: string; params: any; sessionId?: string }

type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  method: string
}

export class CdpConnection {
  closed = false
  onClose?: () => void

  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, Pending>()
  private listeners = new Set<(event: CdpEvent) => void>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = (message) => this.handleMessage(message.data)
    ws.onclose = () => this.handleClose()
    ws.onerror = () => {}
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), timeoutMs)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('连接浏览器调试端口失败'))
      }
    })
    return new CdpConnection(ws)
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`CDP 已断开：${method}`))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      const payload: Record<string, unknown> = { id, method, params }
      if (sessionId) payload.sessionId = sessionId
      try {
        this.ws.send(JSON.stringify(payload))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error as Error)
      }
    })
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close(): void {
    if (this.closed) return
    try {
      this.ws.close()
    } catch {
      /* 已经关了 */
    }
    this.handleClose()
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== 'string') return
    let message: any
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message ?? 'CDP error'}`))
      else pending.resolve(message.result ?? {})
      return
    }
    if (typeof message.method === 'string') {
      const event: CdpEvent = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId }
      for (const listener of this.listeners) {
        try {
          listener(event)
        } catch {
          /* 监听者自己的错误不影响别人 */
        }
      }
    }
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`CDP 已断开：${pending.method}`))
    }
    this.pending.clear()
    this.onClose?.()
  }
}
