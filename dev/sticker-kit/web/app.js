/** Keep the frame clock independent of catalog edits. At most one hover preview plays alongside it. */
'use strict'
const $ = id => document.getElementById(id)
const paths = {
  spark:'M9 3Q9 12 1 12Q9 12 9 21Q9 12 17 12Q9 12 9 3ZM18 2v6m-3-3h6m-2 10v6m-3-3h6',
  again:'M3 5v6h6M3 11A9 9 0 1 1 6 19',
  search:'M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0m-2 5 6 6',
  grid:'M3 3h18v18H3z M9 3v18m6-18v18M3 9h18M3 15h18',
  auto:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 3v18M12 7h7M12 11h8M12 15h8M12 19h5',
  dark:'M20.5 15A9 9 0 0 1 9 3.5 9 9 0 1 0 20.5 15Z',
  light:'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.6 1.6M17.4 17.4 19 19M5 19l1.6-1.6M17.4 6.6 19 5',
  file:'M14 2H5v20h14V7zM14 2v5h5M9 12h6M9 16h4',
  download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  down:'m6 9 6 6 6-6',
  prev:'M5 5v14M18 5 8 12l10 7z',next:'M19 5v14M6 5l10 7-10 7z',
  play:'M6 4.5v15l13-7.5z',pause:'M6.5 5h3v14h-3zm8 0h3v14h-3z'
}
function icon(key) {
  const el = document.createElementNS('http://www.w3.org/2000/svg','svg')
  el.setAttribute('viewBox','0 0 24 24')
  el.setAttribute('aria-hidden','true')
  el.innerHTML = '<path d="'+paths[key]+'" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" fill="'+(['next','prev','play','pause'].includes(key)?'currentColor':'none')+'"/>'
  return el
}
document.querySelectorAll('[data-icon]').forEach(el => el.prepend(icon(el.dataset.icon)))

const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const timeline = $('timeline')
const group = $('group')
let catalog, byId, selected, player, hover, frame = 0, theme = 0, backdrop = 0
let playing = !reduced.matches
let request = 0
let reacting = false, generic = false, center, loaded, resume

function notice(message) {
  $('notice').hidden = !message
  $('notice').textContent = message || ''
}

async function decode(item) {
  const response = await fetch(item.tgs)
  if (!response.ok) throw Error('读取 TGS 失败 (' + response.status + ')')
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'))
  const json = await new Response(stream).blob()
  return { json, data: JSON.parse(await json.text()) }
}

function load(container, animationData, loop = true) {
  return lottie.loadAnimation({
    container, animationData, renderer: 'svg', loop, autoplay: false,
    rendererSettings: { focusable: false }
  })
}

function syncPlayback() {
  player?.setSpeed(Number($('rate').value))
  if (playing && !document.hidden) player?.play()
  else player?.pause()
  $('play').replaceChildren(icon(playing ? 'pause' : 'play'))
  $('play').title = playing ? '暂停 (空格)' : '播放 (空格)'
  $('play').setAttribute('aria-label', playing ? '暂停' : '播放')
}

function showFrame(time) {
  const index = Math.min(Number(timeline.max), Math.max(0, Math.floor(time)))
  if (index === frame) return
  frame = index
  timeline.value = frame
  timeline.style.setProperty('--progress', 100 * frame / Math.max(1, Number(timeline.max)) + '%')
  timeline.setAttribute('aria-valuetext', '第 ' + (frame + 1) + ' 帧')
  $('time').textContent = (frame + 1) + ' / ' + (Number(timeline.max) + 1)
}

function seek(time) {
  if (!player) return
  playing = false
  syncPlayback()
  const count = Number(timeline.max) + 1
  const target = (time + count) % count
  player.goToAndStop(target, true)
  showFrame(target)
}

function replay() {
  if (!player) return
  player.goToAndStop(0, true)
  playing = true
  syncPlayback()
}

async function select(item, modeChanged = false) {
  stopHover()
  const same = selected?.id === item.id
  if (!same) generic = false
  const custom = reacting && item.around && !generic
  const clip = reacting ? (custom ? item.around : catalog.aroundDefault) : item
  const keepPlayer = same && !modeChanged && selected.tgs === item.tgs && loaded === clip.tgs && player &&
    (!reacting || (selected.center?.tgs === item.center?.tgs && selected.restFrame === item.restFrame))
  if (!same) resume = null
  selected = item
  if (location.hash.slice(1) !== item.id) location.replace('#' + item.id)
  $('name').textContent = item.name
  $('identifier').textContent = item.id
  $('modes').hidden = !reacting
  $('stage').classList.toggle('reaction', reacting)
  $('react').setAttribute('aria-pressed', reacting)
  $('react').lastChild.textContent = reacting ? '返回贴纸' : '预览回应'
  $('source').textContent = custom ? '专属环绕' : '通用环绕'
  $('source').title = (item.center ? '独立中心动画' : '完整原贴纸') + ' · ' + (custom ? 'around/' + item.id : 'defaults/around') + '.tgs'
  $('save-center').hidden = !item.center
  $('save-center').href = item.center?.tgs || item.tgs
  $('save-center').download = item.id + '.center.tgs'
  $('generic').hidden = !item.around
  $('generic').setAttribute('aria-pressed', generic)
  $('generic').textContent = generic ? '切回专属' : '切换通用'
  document.querySelectorAll('.cell').forEach(button =>
    button.setAttribute('aria-pressed', button.dataset.id === item.id))
  if (keepPlayer) return
  const token = ++request
  const start = modeChanged ? (reacting ? 0 : resume?.frame ?? 0) : (same ? frame : 0)
  if (reacting && !same) playing = !reduced.matches
  player?.destroy()
  center?.destroy()
  center = null
  player = null
  $('viewer').setAttribute('aria-busy', 'true')
  URL.revokeObjectURL($('save-json').href)
  for (const link of document.querySelectorAll('.export a')) link.removeAttribute('href')
  try {
    const [{ data, json }, base] = await Promise.all([decode(clip), reacting ? decode(item.center || item) : null])
    if (token !== request) return
    loaded = clip.tgs
    const { w, h, fr, op } = data
    $('dims').textContent = w + ' × ' + h
    $('fps').textContent = fr + ' fps'
    // Allow the centre to finish even when the burst is much shorter.
    const duration = base ? Math.max(op, base.data.op) + 1 : op
    $('length').textContent = (duration / fr).toFixed(2) + ' s'
    const rest = base ? (item.restFrame ?? (item.center ? base.data.op - 1 : 0)) : 0
    $('length').title = base ? '环绕 ' + op + ' 帧 · 中心 ' + base.data.op + ' 帧 · 停在中心第 ' + (rest + 1) + ' 帧' : ''
    $('size').textContent = (clip.bytes / 1024).toFixed(1) + ' KiB'
    $('size').title = 'TGS ' + clip.bytes + ' 字节'
    timeline.max = duration - 1
    if (base) center = load($('center'), base.data)
    player = load($(base ? 'around' : 'center'), data, !base)
    if (base) player.setSegment(0, duration)
    // A single clock also drives scrubbing, slow motion and live replacements.
    player.addEventListener('enterFrame', event => {
      if (token !== request) return
      if (center) {
        const t = event.currentTime
        $('around').hidden = t >= op
        center.goToAndStop(t < center.totalFrames ? t : rest, true)
      }
      showFrame(event.currentTime)
    })
    if (base) player.addEventListener('complete', () => {
      if (token !== request) return
      playing = false
      syncPlayback()
    })
    player.addEventListener('error', () => notice(item.id + ' 播放失败，请检查图层和关键帧'))
    frame = -1
    $('around').hidden = false
    showFrame(start)
    player.goToAndStop(frame, true)
    syncPlayback()
    const filename = reacting ? (custom ? item.id : '_default') + '.around' : item.id
    $('save-tgs').lastChild.textContent = reacting ? '下载环绕 TGS' : '下载 TGS'
    $('save-tgs').href = clip.tgs
    $('save-tgs').download = filename + '.tgs'
    $('save-json').href = URL.createObjectURL(json)
    $('save-json').download = filename + '.json'
  } catch (error) {
    if (token === request) notice(item.id + ' — ' + error.message)
  } finally {
    if (token === request) $('viewer').setAttribute('aria-busy', 'false')
  }
}

function stopHover() {
  if (!hover) return
  clearTimeout(hover.timer)
  hover.animation?.destroy()
  hover.host.remove()
  hover.image.hidden = false
  hover = null
}

function preview(image, item) {
  stopHover()
  if (item.id === selected.id || reduced.matches) return
  const target = { image, host: document.createElement('span') }
  hover = target
  target.timer = setTimeout(async () => {
    try {
      const { data } = await decode(item)
      if (target !== hover || document.hidden) return
      target.host.className = 'motion'
      image.after(target.host)
      target.animation = load(target.host, data)
      image.hidden = true
      target.animation.play()
    } catch (error) {
      if (target === hover) {
        stopHover()
        notice(item.id + ' — ' + error.message)
      }
    }
  }, 180)
}

function cell(item, featured = false) {
  const button = document.createElement('button')
  button.className = 'cell'
  button.dataset.id = item.id
  button.title = item.name + ' (' + item.id + ')'
  button.setAttribute('aria-label', item.name)
  button.setAttribute('aria-pressed', item.id === selected?.id)
  const thumb = document.createElement('span')
  thumb.className = 'thumb'
  const image = new Image(160, 160)
  image.alt = ''
  image.className = 'rest'
  image.loading = featured ? 'eager' : 'lazy'
  image.src = item.cover
  thumb.append(image)
  button.append(thumb)
  if (featured) {
    const caption = document.createElement('span')
    caption.className = 'caption'
    caption.textContent = item.name
    button.append(caption)
  }
  button.onpointerenter = e => {
    if (e.pointerType === 'mouse') preview(image, item)
  }
  button.onpointerleave = stopHover
  button.onclick = () => {
    select(item)
    if (matchMedia('(max-width:820px)').matches)
      $('viewer').scrollIntoView({ block: 'nearest', behavior: reduced.matches ? 'instant' : 'smooth' })
  }
  return button
}

function populate() {
  stopHover()
  const query = $('search').value.toLowerCase().trim().replace(/^u\+/, '').replaceAll('\ufe0f', '')
  const fragment = document.createDocumentFragment()
  let count = 0
  catalog.groups.forEach((label, index) => {
    if (group.value && label !== group.value) return
    const matches = catalog.items.filter(item => item.group === index &&
      [item.name, label, item.symbol, item.id].join(' ').toLowerCase().replaceAll('\ufe0f', '').includes(query))
    if (!matches.length) return
    count += matches.length
    const section = document.createElement('section')
    const heading = document.createElement('h3')
    heading.textContent = label
    const grid = document.createElement('div')
    grid.className = 'grid'
    grid.append(...matches.map(item => cell(item)))
    section.append(heading, grid)
    fragment.append(section)
  })
  $('count').textContent = count
  if (!count) {
    const empty = document.createElement('p')
    empty.textContent = '没有找到匹配的贴纸'
    fragment.append(empty)
  }
  $('list').replaceChildren(fragment)
}

function update({ catalog: next, error, progress }) {
  if (progress) $('status').textContent = '正在生成预览 ' + progress.index + ' / ' + progress.total
  $('status').hidden = Boolean(next || error)
  notice(error && (next ? '保留上一次预览。' : '') + error)
  if (error) $('pack').removeAttribute('href')
  else if (next) $('pack').href = next.revision + '.ccpack'
  if (!next || next.revision === catalog?.revision) return
  const focus = document.activeElement
  const previousGroup = group.value
  catalog = next
  byId = new Map(next.items.map(item => [item.id, item]))
  document.querySelector('main').hidden = false
  document.title = next.title + ' | 贴纸放映室'
  $('title').textContent = next.title
  $('version').textContent = next.version
  group.replaceChildren(new Option('全部分组', ''), ...next.groups.map(name => new Option(name, name)))
  if (next.groups.includes(previousGroup)) group.value = previousGroup
  $('featured').replaceChildren(...next.primary.map(id => cell(byId.get(id), true)))
  populate()
  select(byId.get(location.hash.slice(1)) || byId.get(next.primary[0]))
  if (focus.matches('.cell')) {
    const section = focus.querySelector('.caption') ? $('featured') : $('list')
    section.querySelector('[data-id="' + focus.dataset.id + '"]')?.focus({ preventScroll: true })
  }
}

group.onchange = $('search').oninput = populate
$('react').onclick = () => {
  if (!selected) return
  if (!reacting) resume = { frame, playing }
  reacting = !reacting
  generic = false
  playing = reacting || (resume?.playing ?? !reduced.matches)
  select(selected, true)
}
$('generic').onclick = () => {
  generic = !generic
  playing = true
  select(selected, true)
}
$('again').onclick = replay
$('canvas').onclick = $('play').onclick = () => {
  if (reacting && !playing && frame >= Number(timeline.max)) return replay()
  playing = !playing
  syncPlayback()
}
$('prev').onclick = () => seek(frame - 1)
$('next').onclick = () => seek(frame + 1)
timeline.oninput = () => seek(Number(timeline.value))
$('rate').onchange = syncPlayback
$('backdrop').onclick = () => {
  $('stage').dataset.bg = ['warm', 'grid', 'night', 'paper'][++backdrop % 4]
}
$('theme').onclick = () => {
  theme = (theme + 1) % 3
  document.documentElement.style.colorScheme = ['light dark', 'light', 'dark'][theme]
  $('theme').replaceChildren(icon(['auto', 'light', 'dark'][theme]))
  $('theme').title = ['主题跟随系统', '浅色主题', '深色主题'][theme]
  $('theme').setAttribute('aria-label', $('theme').title)
}
document.addEventListener('keydown', e => {
  if (e.target.matches('input,select,button,a') || e.altKey || e.ctrlKey || e.metaKey) return
  if (!['Space', 'ArrowLeft', 'ArrowRight'].includes(e.code)) return
  e.preventDefault()
  if (e.code === 'Space') $('play').click()
  else seek(frame + (e.code === 'ArrowLeft' ? -1 : 1))
})
addEventListener('scroll', stopHover, { passive: true })
document.addEventListener('visibilitychange', () => { stopHover(); syncPlayback() })
reduced.addEventListener('change', () => {
  if (reduced.matches) {
    stopHover()
    playing = false
    syncPlayback()
  }
})
addEventListener('hashchange', () => {
  const item = byId?.get(location.hash.slice(1))
  if (item && item !== selected) select(item)
})

if (window.stickerPack) {
  update({ catalog: window.stickerPack })
} else {
  const events = new EventSource('/events')
  events.onmessage = event => update(JSON.parse(event.data))
  events.onerror = () => notice('预览服务已断开，正在重新连接…')
}
