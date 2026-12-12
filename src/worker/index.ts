// 微信读书插件的 worker：只负责把本机浏览器里的官方网页版接到 Orca 面板上。
import type { OrcaWorkerApi } from 'orca/worker'
import { ReaderSession } from './session'
import '../protocol'

let session: ReaderSession | undefined
let registrations: { dispose(): void }[] = []

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await deactivate()
  const current = (session = new ReaderSession(orca))

  registrations = [
    orca.panels.handle('reader.open', (input) => current.open(input)),
    orca.panels.handle('reader.status', () => current.state),
    orca.panels.handle('reader.resize', async (input) => {
      await current.resize(input)
      return null
    }),
    orca.panels.handle('reader.input', async (input) => {
      await current.input(input.events ?? [])
      return null
    }),
    orca.panels.handle('reader.nav', (input) => current.nav(input)),
    orca.panels.handle('reader.close', () => current.close('已手动关闭后台浏览器')),
    orca.panels.handle('boss.set', (input) => current.setHidden(Boolean(input.hidden))),
    orca.commands.register('weread.boss', async () => {
      await current.toggleHidden()
    }),
    orca.commands.register('weread.stopBrowser', async () => {
      await current.close('已手动关闭后台浏览器')
    }),
    orca.settings.onDidChange(() => {
      void current.refreshSettings().catch((error) => orca.log(`应用设置失败：${error instanceof Error ? error.message : error}`))
    })
  ]
  // worker 是新起的（开发重载、被 Orca 重启），浏览器一定没在跑：通知还开着的面板刷新。
  current.announce()
}

export async function deactivate(): Promise<void> {
  for (const registration of registrations) registration.dispose()
  registrations = []
  const old = session
  session = undefined
  // 无论怎么退出，都不能把后台浏览器留在系统里。
  await old?.shutdown().catch(() => {})
}
