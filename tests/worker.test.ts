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
  const orca = {
    log: (text: string) => logs.push(text),
    panels: { post() {} },
    host: { call: async () => ({ ok: true }) }
  } as unknown as OrcaWorkerApi
  const session = new ReaderSession(orca)
  if (send) {
    // 仅在测试内替换底层连接，不启动真实浏览器，不读取任何用户配置。
    Object.assign(session, { conn: { closed: false, send }, sid: 'test-session' })
    session.state.status = 'ready'
  }
  return { session, logs }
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
