// Only imported for npm run demo. The panel, key handling and buttons are real.
// Its browser connection is replaced with two pages of original sample text.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PNG } from 'pngjs'
import gifenc from 'gifenc'

const pages = [
  [
    '火车到站的时候，雨还没有停。站台很短，最后两节车厢留在了山洞里。走下车的人，一半撑开伞，一半挤到了屋檐下。',
    '我站在一块褪了色的时刻表前，找回城的那一班车。身后的小卖部传来水壶的哨声。老板娘探出头来，问我要不要喝杯茶。',
    '“还早呢，”她说，“这条线上的车，逢雨总要慢一点。”'
  ],
  [
    '她把茶杯搁在窗台上，给我让出一把小木椅。雨水顺着屋檐往下流，落在一只倒扣的铁皮桶上，敲出清脆的响声。',
    '桌上有一本旧杂志，封面画着一列穿过稻田的绿皮火车。翻开第一页，里面夹着一张车票。日期是十年前的今天。',
    '我把车票放回原处。远处山谷里响起一声汽笛，老板娘慢悠悠地给我添了点热水。'
  ]
]

function drawPage(paragraphs, page) {
  const stage = document.getElementById('stage')
  const w = stage.clientWidth, h = stage.clientHeight
  const c = document.createElement('canvas')
  c.width = w * 2
  c.height = h * 2
  const ctx = c.getContext('2d')
  ctx.scale(2, 2)
  ctx.fillStyle = '#1b1f22'
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#a0abae'
  ctx.font = '13px "Microsoft YaHei",sans-serif'
  ctx.fillText('第二章　小站', 34, 44)
  ctx.textAlign = 'right'
  ctx.fillText(page + ' / 2', w - 34, 44)
  ctx.textAlign = 'left'
  ctx.strokeStyle = '#31383c'
  ctx.beginPath()
  ctx.moveTo(34, 65)
  ctx.lineTo(w - 34, 65)
  ctx.stroke()
  ctx.fillStyle = '#d9dfdf'
  ctx.font = '18px "Microsoft YaHei",sans-serif'
  let y = 112
  for (const paragraph of paragraphs) {
    let line = '　　'
    for (const ch of paragraph) {
      if (ctx.measureText(line + ch).width > w - 68 && !'，。！？；：、）》」』”'.includes(ch)) {
        ctx.fillText(line, 34, y)
        y += 34
        line = ''
      }
      line += ch
    }
    if (line) { ctx.fillText(line, 34, y); y += 34 }
    y += 16
  }
  ctx.fillStyle = '#879197'
  ctx.font = '11px "Microsoft YaHei",sans-serif'
  ctx.fillText('原创示例文字', 34, h - 26)
  fixture.emit('reader.frame', {seq:page, data:c.toDataURL('image/jpeg', .98).split(',')[1], w, h})
}

export async function recordDemo({send, evaluate, click, waitFor, output, save, base}) {
  const frames = []
  const settle = () => evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
  const paint = async page => {
    await evaluate(`(${drawPage})(${JSON.stringify(pages[page - 1])}, ${page})`)
    await waitFor(() => evaluate("document.getElementById('screen').width===880 && overlay.hidden"), 'demo frame')
    await settle()
  }
  const snap = async (step, delay, selector) => {
    const point = selector && await evaluate(`(() => {
      const el = document.querySelector('${selector}')
      const r = el.getBoundingClientRect()
      const ratio = el.type === 'range' ? (el.valueAsNumber - 20) / 80 : .5
      return [r.left + r.width * ratio, r.top + r.height / 2]
    })()`)
    const { data } = await send('Page.captureScreenshot', {format:'png', fromSurface:true})
    frames.push({step, delay, point, data})
  }
  const escape = async () => {
    for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent', {type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    await settle()
  }
  await evaluate(`fixture.change({title:'雨里的慢车'});document.activeElement.blur()`)
  await paint(1)
  await save('reading.png')
  await snap(1, 1200)
  await snap(1, 420, '#page-next')
  await evaluate('fixture.holdInput=true;fixture.resolveInput=null')
  await click('#page-next')
  await waitFor(()=>evaluate("Boolean(fixture.resolveInput) && document.querySelector('#reading-status').dataset.feedback==='sending'"),'paging screenshot')
  const clip = await evaluate(`(() => {const {x,y,width,height}=document.querySelector('#reader-footer').getBoundingClientRect();return {x,y,width,height,scale:1};})()`)
  await save('page-feedback.png', clip)
  await snap(1, 400, '#page-next')
  await evaluate('fixture.holdInput=false;fixture.resolveInput()')
  await waitFor(()=>evaluate("document.querySelector('#reading-status').dataset.feedback==='sent'"), 'turn complete')
  await paint(2)
  await snap(1, 1000)
  await waitFor(()=>evaluate("!document.querySelector('#reading-status').dataset.feedback"), 'turn feedback cleared')
  await snap(2, 350, '[data-act=display]')
  await click('[data-act=display]')
  await settle()
  await save('appearance.png')
  await snap(2, 650)
  for (const value of [95, 90, 85, 80, 75, 70]) {
    await evaluate(`brightness.value=${value};brightness.dispatchEvent(new Event('input'))`)
    await settle()
    await snap(2, value === 70 ? 850 : 100, '#brightness')
  }
  await evaluate("brightness.dispatchEvent(new Event('change'))")
  await click('[data-act=display]')
  await snap(3, 450, '[data-act=focus]')
  await click('[data-act=focus]')
  await paint(2)
  await save('focus.png')
  await snap(3, 1400)
  await escape()
  await waitFor(()=>evaluate('!boss.hidden'),'concealed screenshot')
  await save('code-mode.png')
  await snap(4, 1900)
  await escape()
  await paint(2)
  await snap(5, 1500)
  await click('#exit-focus')
  await paint(2)
  await snap(5, 850)

  // Render the captions separately, so none of the demo UI ships in the panel.
  await send('Emulation.setDeviceMetricsOverride',{width:900,height:672,deviceScaleFactor:1,mobile:false})
  await send('Page.navigate', {url:base + '/demo'})
  await waitFor(()=>evaluate("!!document.getElementById('panel')"), 'demo captions')
  const gif = gifenc.GIFEncoder()
  for (const [index, frame] of frames.entries()) {
    await evaluate(`(async () => {
      document.querySelectorAll('li').forEach((el,i)=>el.classList.toggle('active', i+1===${frame.step}))
      panel.src = 'data:image/png;base64,${frame.data}'
      const point = ${JSON.stringify(frame.point || null)}
      pointer.hidden = !point
      if (point) pointer.style.transform = 'translate(' + point[0]*.8 + 'px,' + point[1]*.8 + 'px)'
      track.style.width = '${(index+1)/frames.length*100}%'
      await panel.decode()
      await document.fonts.ready
    })()`)
    await settle()
    const {data} = await send('Page.captureScreenshot', {format:'png', fromSurface:true})
    const png = PNG.sync.read(Buffer.from(data, 'base64'))
    const palette = gifenc.quantize(png.data, 256)
    gif.writeFrame(gifenc.applyPalette(png.data, palette), png.width, png.height, {palette, delay:frame.delay, repeat:0})
  }
  gif.finish()
  await writeFile(path.join(output,'reader-demo.gif'), gif.bytes())
}
