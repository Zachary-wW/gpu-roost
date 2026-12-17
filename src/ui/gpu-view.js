import { button, el, group } from './controls.js'

export function modelLabel(devices) {
  const models = new Map()
  for (const g of devices) {
    const model = g.model?.replace(/^NVIDIA /, '') || 'GPU'
    models.set(model, (models.get(model) || 0) + 1)
  }
  return [...models].map(([model, n]) => n + ' × ' + model).join(' · ')
}

export function gpuSection(name, label, entry, onToggle) {
  const toggle = button(label || 'GPU', onToggle, 'gpu-toggle')
  toggle.setAttribute('aria-label', name + ' GPU 状态')
  toggle.setAttribute('aria-expanded', String(!!entry))
  const section = group(
    'gpu-section',
    group('gpu-line', toggle, entry?.at && !entry.error && el('small', 'timestamp', entry.at)),
  )
  section.dataset.name = name
  if (!entry) return section
  if (entry.loading && !entry.data) section.append(el('p', 'muted', '正在读取 GPU…'))
  else if (entry.error || !entry.data)
    section.append(el('p', 'muted', '无法读取 GPU · ' + (entry.error || '请重试')))
  else if (!entry.data.devices.length) section.append(el('p', 'muted', '未检测到 GPU'))
  else section.append(metrics(entry.data))
  return section
}
const gib = (n) => (n / 1024 ** 3).toFixed(1)
function metrics({ devices: gpus, stale, claimsUnknown }) {
  const box = group('metrics')
  if (stale) box.append(el('small', 'warn', '数据已过期'))
  if (claimsUnknown) box.append(el('small', 'warn', '申请记录未知'))
  const devices = group(
    'devices',
    group('device-grid device-head', ...['GPU', '显存占用', '计算'].map((t) => el('span', '', t))),
  )
  for (const g of gpus) {
    const index = g.index ?? '?'
    const load = g.percent
    const mem = g.memory
    const claim = g.claimed
    const valid = mem && mem.totalBytes > 0
    const amount = valid ? gib(mem.usedBytes) + ' / ' + gib(mem.totalBytes) : '未知'
    const used = valid ? amount + ' GiB' : '显存未知'
    const usage = load == null ? '—' : load + '%'
    const ratio = valid ? mem.usedBytes / mem.totalBytes : null
    const percent = valid ? Math.round(ratio * 100) + '%' : '—'
    const label =
      'GPU ' +
      index +
      ' · 显存 ' +
      percent +
      ' · ' +
      used +
      ' · 计算利用率 ' +
      usage +
      (claim ? ' · 已申请' : '')
    const meter = valid
      ? document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      : el('span', 'no-reading')
    if (valid) {
      meter.setAttribute('class', 'memory-bar')
      meter.setAttribute('role', 'meter')
      meter.setAttribute('aria-valuenow', String(ratio * 100))
      const level = document.createElementNS(meter.namespaceURI, 'rect')
      level.setAttribute('width', ratio * 100 + '%')
      level.setAttribute('height', '8')
      level.setAttribute('rx', '4')
      meter.append(level)
      meter.setAttribute('aria-label', 'GPU ' + index + ' 显存占用')
      meter.setAttribute('aria-valuetext', percent + ' · ' + used)
    }
    const fill = el('span', 'memory')
    fill.append(meter, el('span', '', percent))
    const row = group(
      'device-grid device',
      el('span', claim ? 'claimed' : '', index),
      fill,
      el('span', 'compute', usage),
    )
    row.title = label + (g.processes == null ? '' : ' · ' + g.processes + ' 个进程')
    devices.append(row)
    if (claim && g.expiresAt) {
      const until = new Date(g.expiresAt).toLocaleString()
      const note = el('small', 'muted', [g.owner, g.purpose].filter(Boolean).join(' · '))
      note.translate = false
      devices.append(group('claim-note', note, el('small', '', '申请截止'), el('small', '', until)))
    }
  }
  box.append(devices)
  return box
}
