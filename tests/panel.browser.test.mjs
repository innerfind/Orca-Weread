// 用真实 Chromium 运行面板；Orca 桥接用可控测试替身，不访问微信读书或个人浏览器配置。
// node --test tests/panel.browser.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const root = fileURLToPath(new URL('../', import.meta.url))
const browser = [process.env.TEST_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/google-chrome'
].find(p => p && existsSync(p))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!browser && process.env.README_SCREENSHOTS === '1') throw new Error('Set TEST_BROWSER to your Edge or Chrome executable.')

const mock = `
const listeners = new Map();
const fixture = window.fixture = {
  state: {status:'ready',url:'https://weread.qq.com/web/reader/ui-test',title:'测试阅读',hidden:false},
  calls: [], errors: [], failInput: false, holdInput: false, resolveInput: null,
  settings: {brightness:100,grayscale:false,bossStyle:'code',pageTheme:'dark'},
  emit(name, data) { for (const fn of listeners.get(name) ?? []) fn(data); },
  change(patch) { Object.assign(this.state, patch); this.emit('reader.state', {...this.state}); }
};
window.addEventListener('error', e => fixture.errors.push(e.message));
window.addEventListener('unhandledrejection', e => fixture.errors.push(String(e.reason)));
window.orca = {
  plugin: {
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return {dispose(){}}; },
    async request(name, input) {
      fixture.calls.push({name, input});
      if (name === 'reader.input') {
        if (fixture.failInput) throw new Error('模拟连接中断');
        if (fixture.holdInput) await new Promise(resolve => fixture.resolveInput = resolve);
        return null;
      }
      if (name === 'reader.nav') {
        fixture.state.url = input.action === 'shelf' ? 'https://weread.qq.com/web/shelf' : 'https://weread.qq.com/';
      }
      if (name === 'reader.close') fixture.change({status:'stopped',message:'已关闭'});
      if (name === 'boss.set') fixture.change({hidden:input.hidden});
      if (name === 'reader.resize') return null;
      return {...fixture.state};
    }
  },
  settings: {
    async get() { return {...fixture.settings}; },
    async set(key, value) {
      if (fixture.failSettings) throw new Error('settings unavailable');
      fixture.settings[key] = value;
      fixture.emit('settings', {key});
    },
    onDidChange(fn){return orca.plugin.on('settings',fn);}
  },
  shell: {async openExternal(url){ fixture.calls.push({name:'external',input:{url}}); return {opened:true}; }}
};
`

async function waitFor(fn, message, timeout = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await fn()) return
    await delay(40)
  }
  throw new Error(`Timeout: ${message}`)
}

test('panel: layout, paging feedback, failure, concealment and pointer input', { skip: !browser, timeout: 90000 }, async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'orca-weread-ui-test-'))
  const files = new Map([
    ['/', 'src/panel/index.html'], ['/styles.css', 'src/panel/styles.css'],
    ['/main.ts', 'src/panel/main.ts'], ['/boss', 'src/panel/boss.ts'],
    ['/demo', 'tests/fixtures/demo.html'],
    ['/overview', 'tests/fixtures/orca-overview.html'],
    ['/marketplace', 'tests/fixtures/marketplace.html']
  ])
  for (const name of ['reading', 'orca-overview', 'appearance', 'focus', 'code-mode']) {
    files.set('/' + name + '.png', 'assets/readme/' + name + '.png')
  }
  const server = createServer(async (req, res) => {
    try {
      const route = new URL(req.url, 'http://localhost').pathname
      if (route === '/mock.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(mock); return }
      const file = files.get(route)
      if (!file) { res.writeHead(404).end(); return }
      if (file.endsWith('.png')) {
        res.setHeader('Content-Type', 'image/png')
        res.end(await readFile(path.join(root, file)))
        return
      }
      let body = await readFile(path.join(root, file), 'utf8')
      const type = file.endsWith('.ts') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
      if (file.endsWith('.ts')) body = stripTypeScriptTypes(body)
      if (route === '/') body = body.replace('<script type="module"', '<script src="/mock.js"></script><script type="module"')
      res.setHeader('Content-Type', `${type}; charset=utf-8`)
      res.end(body)
    } catch (error) { res.writeHead(500).end(String(error)) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let ws
  let child
  const pending = new Map()
  let nextId = 0
  let sessionId
  function send(method, params = {}, session = sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      // 首次启动临时 Edge 配置时，导航有时会等待浏览器进程初始化。
      const timeout = method === 'Page.navigate' ? 30000 : 10000
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, timeout)
      pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, method, params, ...(session ? {sessionId: session} : {}) }))
    })
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  async function click(selector, release = true) {
    const point = await evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
    if (release) await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
    return point
  }
  try {
    child = spawn(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
      '--disable-background-networking', 'about:blank'], { stdio:'ignore', windowsHide: true })
    child.on('error', () => {})
    const portFile = path.join(profile, 'DevToolsActivePort')
    await waitFor(async () => {
      // Edge 的启动器可能先退出 0，再由接手的浏览器写入端口文件。
      if (child.exitCode !== null && child.exitCode !== 0) throw new Error(`Browser exited: ${child.exitCode}`)
      return existsSync(portFile) && /^\d+\r?\n\/devtools\/browser\/.+/.test(await readFile(portFile, 'utf8'))
    }, 'browser startup', 20000)
    const [port, endpoint] = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/)
    ws = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`)
    await new Promise((resolve, reject) => { ws.onopen=resolve; ws.onerror=reject })
    ws.onmessage = e => {
      const m=JSON.parse(e.data), p=pending.get(m.id)
      if (!p) return
      pending.delete(m.id); clearTimeout(p.timer)
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result)
    }
    const targets = await send('Target.getTargets')
    const targetId = targets.targetInfos.find(x => x.type === 'page').targetId
    sessionId = (await send('Target.attachToTarget', {targetId, flatten:true})).sessionId
    await send('Emulation.setDeviceMetricsOverride', {width:520,height:800,deviceScaleFactor:1.5,mobile:false})
    await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}/`})
    await waitFor(() => evaluate(`Boolean(window.fixture && fixture.calls.some(x=>x.name==='reader.open') && !document.querySelector('#page-next').disabled)`), 'panel ready')

    await t.test('toolbar/footer fit widths 240–720; active navigation and disabled states', async () => {
      for (const width of [240,280,320,321,341,389,410,411,440,520,720]) {
        await send('Emulation.setDeviceMetricsOverride', {width,height:800,deviceScaleFactor:1.5,mobile:false})
        await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
        const layout = await evaluate(`(() => {
          const within = s => [...document.querySelectorAll(s)].every(el=>{const r=el.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight});
          return {buttons:within('#bar button, #reader-footer button'), overflow:document.documentElement.scrollWidth>innerWidth,stage:document.querySelector('#stage').clientHeight};
        })()`)
        assert.equal(layout.buttons, true, `controls clipped at ${width}px`)
        assert.equal(layout.overflow, false, `overflow at ${width}px`)
        assert.ok(layout.stage > 500)
        for (const id of ['display', 'more']) {
          await click(`[data-act="${id}"]`)
          assert.equal(await evaluate(`(() => {
            const el = document.getElementById('${id}');
            const r=el.getBoundingClientRect();
            return !el.hidden && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight && el.scrollWidth<=el.clientWidth
          })()`), true, `${id} clipped at ${width}px`)
          await click(`[data-act="${id}"]`)
        }
      }
      await evaluate(`fixture.change({url:'https://weread.qq.com/web/shelf'})`)
      assert.equal(await evaluate(`document.querySelector('#page-next').disabled`), true)
      assert.equal(await evaluate(`document.querySelector('#page-next').offsetWidth`), 0)
      assert.equal(await evaluate(`document.querySelector('[data-act="shelf"]').getAttribute('aria-current')`), 'page')
      await evaluate(`fixture.change({url:'https://weread.qq.com/web/reader/ui-test'})`)
    })

    await t.test('display preview, persistence, theme sync, reset and write failure', async () => {
      await click('[data-act="display"]')
      await evaluate(`brightness.value=60;brightness.dispatchEvent(new Event('input'))`)
      assert.equal(await evaluate('fixture.settings.brightness'), 100)
      assert.match(await evaluate(`document.getElementById('screen').style.filter`), /brightness\(0.6\)/)
      await evaluate(`brightness.dispatchEvent(new Event('change'))`)
      await click('#grayscale')
      await click('[data-theme="light"]')
      assert.deepEqual(await evaluate('fixture.settings'), {brightness:60,grayscale:true,bossStyle:'code',pageTheme:'light'})
      await evaluate("document.documentElement.classList.add('light')")
      assert.equal(await evaluate("getComputedStyle(document.documentElement).colorScheme"), 'light')
      await evaluate("document.documentElement.classList.remove('light')")
      await click('#reset-display')
      assert.deepEqual(await evaluate('fixture.settings'), {brightness:100,grayscale:false,bossStyle:'code',pageTheme:'dark'})
      await evaluate('fixture.failSettings=true')
      await click('#grayscale')
      await waitFor(()=>evaluate('!notice.hidden && !grayscale.checked'), 'failed write rolled back')
      await evaluate('fixture.failSettings=false')
      await click('[data-act="display"]')
      await click('#notice-dismiss')
    })

    await t.test('focus mode uses full height, survives concealment and exits with Alt+F', async () => {
      await click('[data-act="focus"]')
      assert.equal(await evaluate('stage.clientHeight===innerHeight && bar.hidden'), true)
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`)
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',repeat:true}))`)
      assert.equal(await evaluate(`!boss.hidden && document.querySelector('#exit-focus').inert`), true)
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`)
      assert.equal(await evaluate('bar.hidden && boss.hidden'), true)
      await send('Input.dispatchKeyEvent',{type:'keyDown',key:'f',code:'KeyF',modifiers:1,windowsVirtualKeyCode:70})
      await send('Input.dispatchKeyEvent',{type:'keyUp',key:'f',code:'KeyF',modifiers:1,windowsVirtualKeyCode:70})
      assert.equal(await evaluate('!bar.hidden && stage.clientHeight<innerHeight'), true)
    })

    await t.test('press feedback is immediate; pending disables both buttons; one key pair', async () => {
      await evaluate('fixture.calls=[];fixture.holdInput=true')
      const point = await click('#page-next', false)
      const pressed = await evaluate(`getComputedStyle(document.querySelector('#page-next')).transform`)
      assert.notEqual(pressed, 'none')
      await send('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', buttons:0, clickCount:1})
      await waitFor(() => evaluate(`Boolean(fixture.resolveInput)`), 'input request')
      assert.equal(await evaluate(`document.querySelector('#page-next').getAttribute('aria-busy')`), 'true')
      assert.equal(await evaluate(`document.querySelector('#page-prev').disabled`), true)
      await click('#page-next')
      const inputs = await evaluate(`fixture.calls.filter(x=>x.name==='reader.input')`)
      assert.equal(inputs.length, 1)
      assert.deepEqual(inputs[0].input.events.map(x=>[x.key,x.down]), [['ArrowRight',true],['ArrowRight',false]])
      await evaluate('fixture.holdInput=false;fixture.resolveInput()')
      await waitFor(() => evaluate(`!document.querySelector('#page-next').disabled`), 'input complete')
      assert.equal(await evaluate(`document.querySelector('#reading-label').textContent`), '已发送翻页操作')
      assert.equal(await evaluate(`document.activeElement.id`), 'ime')
    })

    await t.test('keyboard activation keeps button focus after sending', async () => {
      await evaluate(`fixture.calls=[];document.querySelector('#page-prev').focus()`)
      await send('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'})
      await send('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
      await waitFor(()=>evaluate(`fixture.calls.some(x=>x.name==='reader.input') && !document.querySelector('#page-prev').disabled`), 'keyboard activation')
      assert.equal(await evaluate('document.activeElement.id'), 'page-prev')
      assert.equal(await evaluate(`fixture.calls.filter(x=>x.name==='reader.input').length`), 1)
      await send('Input.dispatchKeyEvent', {type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39})
      await send('Input.dispatchKeyEvent', {type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39})
      await waitFor(()=>evaluate("document.activeElement.id==='page-next'"), 'move keyboard focus to next page')
      assert.equal(await evaluate(`fixture.calls.filter(x=>x.name==='reader.input').length`), 2)
    })

    await t.test('input failure is visible and retry succeeds', async () => {
      await evaluate('fixture.failInput=true')
      await click('#page-prev')
      await waitFor(() => evaluate(`document.querySelector('#reading-status').dataset.feedback==='error'`), 'failure feedback')
      assert.equal(await evaluate(`document.querySelector('#reading-label').textContent`), '翻页操作未发送')
      assert.match(await evaluate(`document.querySelector('#reading-hint').textContent`), /模拟连接中断/)
      await evaluate('fixture.failInput=false')
      await click('#page-prev')
      await waitFor(() => evaluate(`document.querySelector('#reading-status').dataset.feedback==='sent'`), 'retry success')
    })

    await t.test('concealment covers controls and prevents focus leakage; Escape restores', async () => {
      await click('[data-act="boss"]')
      const concealed = await evaluate(`({hidden:document.querySelector('#boss').hidden,footer:document.querySelector('#reader-footer').inert,bar:document.querySelector('#bar').inert,stage:document.querySelector('#stage').inert,code:document.querySelector('#boss-text').textContent.length})`)
      assert.deepEqual([concealed.hidden,concealed.footer,concealed.bar,concealed.stage], [false,true,true,true])
      assert.ok(concealed.code>100)
      await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
      await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
      await waitFor(()=>evaluate(`document.querySelector('#boss').hidden && !document.querySelector('#reader-footer').inert`), 'restore')
    })

    await t.test('clicking original webpage pixels shows a local pulse and forwards input', async () => {
      await evaluate(`(() => {
        const c=document.createElement('canvas');c.width=720;c.height=688;
        fixture.emit('reader.frame',{seq:1,data:c.toDataURL('image/jpeg').split(',')[1],w:720,h:688});
      })()`)
      await waitFor(()=>evaluate(`document.querySelector('#screen').style.width==='720px'`), 'test frame painted')
      await click('#screen')
      assert.equal(await evaluate(`document.querySelector('#click-feedback').classList.contains('pulse')`), true)
      await waitFor(()=>evaluate(`fixture.calls.some(x=>x.name==='reader.input' && x.input.events.some(y=>y.t==='tap'))`), 'reader tap')
    })

    await t.test('two shaky taps stay anchored and never emit a text drag or double-click', async () => {
      await evaluate('fixture.calls=[]')
      const top = await evaluate("document.querySelector('#screen').getBoundingClientRect().top")
      for (const count of [1,2]) {
        const origin = { x:500, y:top + 610, button:'left', clickCount:count }
        await send('Input.dispatchMouseEvent',{...origin,type:'mousePressed',buttons:1})
        await send('Input.dispatchMouseEvent',{...origin,x:503,y:origin.y-4,type:'mouseMoved',buttons:1})
        await send('Input.dispatchMouseEvent',{...origin,x:504,y:origin.y-3,type:'mouseReleased',buttons:0})
      }
      const events = await evaluate("fixture.calls.filter(c=>c.name==='reader.input').flatMap(c=>c.input.events)")
      assert.deepEqual(events, Array(2).fill({t:'tap',x:500,y:610,w:720,h:688}))
    })

    await t.test('deliberate text selection retains its original start point', async () => {
      await evaluate('fixture.calls=[]')
      const origin = { x:320, y:310, button:'left', clickCount:1 }
      await send('Input.dispatchMouseEvent',{...origin,type:'mousePressed',buttons:1})
      await send('Input.dispatchMouseEvent',{...origin,x:410,type:'mouseMoved',buttons:1})
      await send('Input.dispatchMouseEvent',{...origin,x:420,type:'mouseReleased',buttons:0})
      const events = await evaluate("fixture.calls.filter(c=>c.name==='reader.input').flatMap(c=>c.input.events)")
      assert.deepEqual(events.map(e=>[e.type,e.x,e.buttons]), [['down',320,1],['move',410,1],['up',420,0]])
    })

    await t.test('bottom page turn sends no browser pointer input after passing over text', async () => {
      await evaluate(`fixture.calls=[];const c=document.querySelector('#screen');
        c.dispatchEvent(new PointerEvent('pointermove',{isPrimary:true,clientX:510,clientY:661}));
        document.querySelector('#page-next').click()`)
      const events = await evaluate("fixture.calls.filter(c=>c.name==='reader.input').flatMap(c=>c.input.events)")
      assert.deepEqual(events.map(e=>[e.t,e.key,e.down]), [['key','ArrowRight',true],['key','ArrowRight',false]])
    })

    await t.test('late response cannot replace stopped-state feedback; no uncaught errors', async () => {
      await evaluate('fixture.holdInput=true;fixture.resolveInput=null')
      await click('#page-next')
      await waitFor(()=>evaluate(`Boolean(fixture.resolveInput)`), 'pending request')
      await evaluate(`fixture.change({status:'stopped',message:'已手动关闭'});fixture.resolveInput()`)
      await waitFor(()=>evaluate(`document.querySelector('#page-next').getAttribute('aria-busy')==='false'`), 'settled after close')
      assert.equal(await evaluate(`document.querySelector('#reading-label').textContent`), '尚未开始')
      assert.equal(await evaluate(`document.querySelector('#page-next').disabled`), true)
      assert.deepEqual(await evaluate('fixture.errors'), [])
    })

    await t.test('recovery controls and no stale pixels on shutdown, including a pending decode', async () => {
      assert.equal(await evaluate(`document.querySelector('#screen').getContext('2d').getImageData(1,1,1,1).data[3]`), 0)
      await evaluate(`fixture.change({status:'error', message:'模拟断线'})`)
      assert.equal(await evaluate(`document.querySelector('#overlay-btn').textContent`), '重试')
      await click('#overlay-home')
      assert.equal(await evaluate(`fixture.calls.filter(c=>c.name==='reader.open').at(-1).input.url`), 'https://weread.qq.com/')
      await evaluate(`(async () => {
        fixture.change({status:'ready'});
        const real = window.createImageBitmap;
        window.createImageBitmap = async blob => {
          const bitmap = await real(blob);
          await new Promise(resolve=>fixture.releaseBitmap=resolve);
          return bitmap;
        };
        const c = document.createElement('canvas');
        fixture.emit('reader.frame',{seq:10,data:c.toDataURL('image/jpeg').split(',')[1],w:300,h:150});
        window.createImageBitmap = real;
      })()`)
      await waitFor(()=>evaluate('Boolean(fixture.releaseBitmap)'), 'hold decoded frame')
      await evaluate(`fixture.change({hidden:true});fixture.change({hidden:false});fixture.releaseBitmap()`)
      assert.equal(await evaluate(`document.querySelector('#screen').getContext('2d').getImageData(1,1,1,1).data[3]`), 0)
      await evaluate(`fixture.change({status:'stopped',message:'已关闭'})`)
      assert.deepEqual(await evaluate('fixture.errors'), [])
    })

    // 显式启用才生成 README 配图；使用真实面板代码和原创示例文字，不访问个人书架或账号。
    // npm ci && npm run demo
    if (process.env.README_SCREENSHOTS === '1') {
      await t.test('generate privacy-safe README screenshots from the real panel', async () => {
        const output = path.join(root, 'assets', 'readme')
        await mkdir(output, { recursive: true })
        await send('Emulation.setDeviceMetricsOverride', {width:440,height:760,deviceScaleFactor:2,mobile:false})
        await evaluate(`fixture.holdInput=false;fixture.failInput=false;fixture.change({status:'ready',url:'https://weread.qq.com/web/reader/ui-test',hidden:false});document.fonts.ready`)
        await waitFor(() => evaluate(`document.querySelector('#stage').clientWidth===440 && !document.querySelector('#page-next').disabled`), 'documentation layout')
        const save = async (name, clip, directory = output) => {
          const result=await send('Page.captureScreenshot',{format:'png',fromSurface:true,...(clip?{clip}: {})})
          await writeFile(path.join(directory,name),Buffer.from(result.data,'base64'))
        }
        const {recordDemo} = await import('./fixtures/demo.mjs')
        await recordDemo({send,evaluate,click,waitFor,output,save,base:`http://127.0.0.1:${server.address().port}`})
        // 整窗图是明确标注的场景合成：虚构项目/agent 输出 + 上面生成的真实插件面板，
        // 不是用户当前 Orca 的屏幕截图，也不把这个布局宣称为官方 UI 的精确复刻。
        await send('Emulation.setDeviceMetricsOverride', {width:1560,height:864,deviceScaleFactor:2,mobile:false})
        await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}/overview`})
        await waitFor(()=>evaluate(`Boolean(document.querySelector('#overview-reader')?.complete && document.querySelector('#overview-reader')?.naturalWidth===880)`),'overview illustration')
        await evaluate('document.fonts.ready')
        await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
        assert.equal(await evaluate(`document.documentElement.scrollWidth===innerWidth && document.documentElement.scrollHeight===innerHeight`),true)
        const bounds=await evaluate(`(() => {const r=document.querySelector('#overview-reader').getBoundingClientRect();return {right:r.right,bottom:r.bottom};})()`)
        assert.ok(bounds.right<=1560 && bounds.bottom<=864)
        await save('orca-overview.png')
        const gallery = path.join(root, 'assets', 'marketplace')
        await mkdir(gallery, {recursive:true})
        await send('Emulation.setDeviceMetricsOverride', {width:1600,height:1000,deviceScaleFactor:1,mobile:false})
        await send('Page.navigate', {url:`http://127.0.0.1:${server.address().port}/marketplace`})
        await waitFor(()=>evaluate("!!document.getElementById('workspace')"), 'gallery layout')
        await evaluate('Promise.all([...document.images].map(img=>img.decode())).then(()=>document.fonts.ready)')
        for (const name of ['workspace', 'focus', 'privacy']) {
          await evaluate(`document.body.className='${name}'`)
          await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
          assert.ok(await evaluate(`document.getElementById('${name}').getBoundingClientRect().width===1600 &&
            document.documentElement.scrollWidth===innerWidth && document.documentElement.scrollHeight===innerHeight`))
          await save(name + '.png', undefined, gallery)
        }
        console.log('Saved README and marketplace screenshots with original demo text and a staged workspace.')
      })
    }
  } finally {
    if (ws?.readyState === WebSocket.OPEN) {
      await send('Browser.close', {}, undefined).catch(()=>{})
      ws.close()
    }
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('test cleanup')) }
    if (child && child.exitCode === null) {
      await Promise.race([once(child,'exit'),delay(1500)])
      if (child.exitCode === null) {
        if (process.platform==='win32') await new Promise(r=>{ const killer=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});killer.on('exit',r);killer.on('error',r) })
        else child.kill('SIGKILL')
      }
    }
    server.closeAllConnections()
    await new Promise(r=>server.close(r))
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  }
})
