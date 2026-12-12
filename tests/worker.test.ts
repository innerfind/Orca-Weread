import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { ReaderSession } from '../src/worker/session'
import type { InputEvent } from '../src/protocol'

const keys: InputEvent[] = [
  { t: 'key', down: true, key: 'ArrowRight', code: 'ArrowRight', vk: 39, mods: 0 },
  { t: 'key', down: false, key: 'ArrowRight', code: 'ArrowRight', vk: 39, mods: 0 }
]

function fixture(send?: (method: string, params: unknown) => Promise<unknown>) {
  const logs: string[] = []
  const frames: unknown[] = []
  const orca = {
    log: (text: string) => logs.push(text),
    panels: { post(name: string, data: unknown) { if (name === 'reader.frame') frames.push(data) } },
    host: { call: async () => ({ ok: true }) }
  } as unknown as OrcaWorkerApi
  const session = new ReaderSession(orca)
  if (send) {
    // 仅在测试内替换底层连接，不启动真实浏览器，不读取任何用户配置。
    Object.assign(session, { conn: { closed: false, send }, sid: 'test-session', scheduleCapture() {} })
    session.state.status = 'ready'
  }
  return { session, logs, frames }
}

test('没有浏览器时输入请求必须失败，不能返回成功', async () => {
  const { session } = fixture()
  await assert.rejects(session.input(keys), /没有在运行/)
})

test('CDP 发送失败会返回调用方，之后仍可继续发送', async () => {
  let fail = true
  const sent: string[] = []
  const { session, logs } = fixture(async (method) => {
    if (fail) throw new Error('模拟连接失败')
    sent.push(method)
    return {}
  })
  await assert.rejects(session.input(keys), /模拟连接失败/)
  assert.equal(logs.length, 1)
  fail = false
  await session.input(keys)
  assert.deepEqual(sent, ['Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'])
})

test('已经开启伪装时拒绝翻页', async () => {
  let count = 0
  const { session } = fixture(async () => { count++; return {} })
  session.state.hidden = true
  await assert.rejects(session.input(keys), /伪装页已开启/)
  assert.equal(count, 0)
})

test('输入还在队列中时开启伪装，不再把排队翻页发给浏览器', async () => {
  let release!: () => void
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let count = 0
  const { session } = fixture(async () => { count++; markStarted(); await gate; return {} })
  const first = session.input([keys[0]])
  await started
  const queued = session.input(keys)
  session.state.hidden = true
  release()
  await first
  await assert.rejects(queued, /阅读已暂停/)
  assert.equal(count, 1)
})

test('快速隐藏再恢复时中断剩余的批量输入', async () => {
  const sent: string[] = []
  const { session } = fixture(async method => {
    if (method.startsWith('Input.')) {
      sent.push(method)
      await session.setHidden(true)
      await session.setHidden(false)
    }
    return {}
  })
  try {
    await assert.rejects(session.input(keys), /阅读已暂停/)
    assert.equal(sent.length, 1)
  } finally {
    await session.setHidden(true)
  }
})

test('大帧在最低画质下按实际滚动位置缩小，保持原输入尺寸', async () => {
  const { session, frames } = fixture(async (method, params) => {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 213 } }
    const { clip } = params as { clip?: { scale: number; y: number } }
    if (!clip) return { data: 'x'.repeat(260_000) }
    assert.equal(clip.y, 213)
    assert.ok(clip.scale < 1)
    return { data: 'small' }
  })
  Object.assign(session, { quality: 40, dirty: true, scheduleCapture() {} })
  await session['capture']()
  assert.equal(frames.length, 0)
  await session['capture']()
  assert.deepEqual(frames, [{ seq: 1, data: 'small', w: 480, h: 800 }])
})

test('持续取帧失败会停止重试并向面板报告，静态页面无需等待下一次更新', async () => {
  const { session } = fixture(async () => { throw new Error('模拟截图超时') })
  Object.assign(session, { dirty: true, scheduleCapture() {} })
  for (let i = 0; i < 3; i++) await session['capture']()
  assert.equal(session.state.status, 'error')
  assert.equal(session['dirty'], false)
})

test('隐藏前发起的异步截图不可在恢复后显示', async () => {
  const { session, frames } = fixture(async method => {
    if (method === 'Page.captureScreenshot') {
      await session.setHidden(true)
      await session.setHidden(false)
    }
    return { data: 'late' }
  })
  Object.assign(session, { dirty: true, scheduleCapture() {} })
  await session['capture']()
  assert.equal(frames.length, 0)
})

test('首次导航后 Edge 切换渲染进程时允许短暂重试', async () => {
  let starts = 0
  const { session } = fixture(async method => {
    if (method === 'Page.startScreencast' && ++starts === 1) {
      throw new Error('Page.startScreencast: Not attached to an active page')
    }
    return {}
  })
  Object.assign(session, { scheduleCapture() {} })
  await session['startCast']()
  assert.equal(starts, 2)
  assert.equal(session['dirty'], true)
})

test('调整面板时等待旧截图完成，只应用最后一次有效尺寸', async () => {
  let finish!: () => void
  const activeCapture = new Promise<void>(resolve => { finish = resolve })
  const widths: number[] = []
  const { session } = fixture(async (method, params) => {
    if (method === 'Emulation.setDeviceMetricsOverride') widths.push((params as {width: number}).width)
    return {}
  })
  Object.assign(session, { activeCapture, scheduleCapture() {} })
  const changes = [400, 520, 520].map(w => session.resize({ w, h: 720, dpr: 1.5 }))
  await Promise.resolve()
  assert.deepEqual(widths, [])
  finish()
  await Promise.all(changes)
  assert.deepEqual(widths, [520])
})

const tap = { t: 'tap', w: 480, h: 800, x: 345, y: 731 } as const

function pagerFixture(hit: number) {
  const sent: Record<string, unknown>[] = []
  const { session } = fixture(async (method, params) => {
    const data = params as Record<string, unknown>
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
    if (method === 'DOM.querySelectorAll') return { nodeIds: String(data.selector).includes(':not(') ? [3,4] : [5,6] }
    if (method === 'DOM.getNodeForLocation') return { nodeId: hit }
    if (method.startsWith('Input.')) sent.push(data)
    return {}
  })
  session.state.url = 'https://weread.qq.com/web/reader/test'
  return { session, sent }
}

test('网页翻页按钮和内部图标只转发完整的方向键，绝不产生鼠标按下', async () => {
  for (const id of [3, 4, 5, 6]) {
    const { session, sent } = pagerFixture(id)
    const key = id < 5 ? 'ArrowLeft' : 'ArrowRight'
    await session.input([tap])
    assert.deepEqual(sent.map(e=>[e.type, e.key]), [['rawKeyDown',key],['keyUp',key]])
  }
})

test('网页浮层和普通文字保留单击，不用固定坐标拦截用户输入', async () => {
  const { session, sent } = pagerFixture(42)
  await session.input([tap])
  assert.deepEqual(sent.map(e=>[e.type,e.x,e.y,e.clickCount]), [['mousePressed',345,731,1],['mouseReleased',345,731,1]])
})

test('旧尺寸的点击不落入重排后的正文', async () => {
  const { session, sent } = pagerFixture(6)
  await session.input([{ ...tap, h: 840 }])
  assert.equal(sent.length, 0)
})

test('8 帧上限包含截图时间，静态画面去重，操作后恢复正常取帧', async () => {
  const {session, frames} = fixture(async () => ({ data: 'same' }))
  Object.assign(session, { captureStartedAt: 1000 })
  assert.equal(session['captureDelay'](1080), 45)
  for (let i=0; i<4; i++) {
    session['dirty'] = true
    await session['capture']()
  }
  assert.equal(frames.length, 1)
  assert.equal(session['captureDelay'](session['captureStartedAt']), 400)
  await session.input(keys)
  assert.equal(session['captureDelay'](session['captureStartedAt']), 125)
  await session.setHidden(true)
  assert.equal(session['lastFrameData'], '')
})
