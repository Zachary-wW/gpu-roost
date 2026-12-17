import { el, group, button, icon, notify, tool } from './controls.js'
import { modelLabel, gpuSection } from './gpu-view.js'
import { installLocale, toggleLocale, localeLabel } from './i18n.js'
import { showSetup } from './setup.js'
import { demoRows, demoGpu } from './demo.js'
import { showForm } from './forms.js'

const main = document.querySelector('main')
const header = document.querySelector('header')
const kinds = { host: '物理机', docker: 'Docker', pod: 'K8s' }
const labels = {
  ...kinds,
  cluster: 'Kubernetes 集群',
  pod: 'Pod 容器',
  host: 'SSH 主机',
  docker: 'Docker 容器',
}
const grants = { off: '关闭', read: '只读', execute: '允许执行' }
const request = (method, payload = {}) => orca.plugin.request(method, payload, { timeoutMs: 90000 })
const action = (name, op, id) => request('roost.action', { name, op, ...(id ? { id } : {}) })
let rows = [],
  aliases = [],
  project = {},
  tab = '',
  inventoryReady = false
let demo = false
let page = 'list',
  current = '',
  search = '',
  scope = '',
  version = 0
const readings = new Map()
const hardware = new Map()
let autoRefresh = true
try {
  autoRefresh = sessionStorage.getItem('refresh-gpu') !== 'off'
} catch {}
const statuses = new Map()
const find = (name) => rows.find((r) => r.name === name)
const list = (kind) => rows.filter((r) => r.kind === kind)
const parentType = () => (tab === 'pod' ? 'cluster' : 'host')
const tabOf = (r) => (r?.kind === 'cluster' ? 'pod' : r?.kind)
const phaseLabel = {
  running: '运行中',
  exited: '已退出',
  paused: '已暂停',
  created: '已创建',
  restarting: '重启中',
  Running: '运行中',
  Pending: '等待中',
  Succeeded: '已完成',
  Failed: '失败',
}
function state(r) {
  if (r.issue) return ['配置错误', 'warn']
  if (!r.active) return ['SSH 未连接', '']
  if (!r.parent) return ['已连接', 'good']
  const s = statuses.get(r.name)
  if (!s) return ['查询中', '']
  return [
    phaseLabel[s.state] || s.state,
    ['Running', 'running'].includes(s.state) ? 'good' : 'warn',
  ]
}
function badge(r) {
  const [text, tone] = state(r)
  const dot = el('span', 'dot ' + tone)
  dot.title = text
  return dot
}
function navigate(next, name = '') {
  page = next
  current = name
  notify('')
  main.replaceChildren()
  window.scrollTo(0, 0)
}
function top(title, back, ...tools) {
  header.replaceChildren(
    group('title', back ? tool('back', '返回', back) : icon('brand'), el('h1', '', title)),
    group('tools', ...tools),
  )
}
function backToList() {
  const old = current
  navigate('list')
  drawList()
  const target = [...main.querySelectorAll('.name')].find((b) => b.textContent === old)
  ;(target || main).focus()
}
function selectTab(kind) {
  readings.clear()
  tab = kind
  scope = ''
  search = ''
  try {
    sessionStorage.setItem('roost-tab', kind)
  } catch {}
  backToList()
  const b = document.getElementById('tab-' + kind)
  b?.focus()
  b?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
async function refresh(initial = false) {
  demo = false
  const token = ++version
  notify('')
  if (!inventoryReady) main.replaceChildren(el('p', 'hint', '正在读取连接…'))
  try {
    const data = await request('roost.list')
    if (token !== version) return
    rows = data.rows
    aliases = data.aliases
    inventoryReady = true
    statuses.clear()
    const reopened = rows.filter(
      (r) => r.active && readings.has(r.key) && tabOf(r) === tab && page === 'list',
    )
    readings.clear()
    for (const r of reopened) loadGpu(r)
    if (!tab) {
      let last
      try {
        last = sessionStorage.getItem('roost-tab')
      } catch {}
      tab = Object.hasOwn(kinds, last) ? last : 'host'
    }
    if (page === 'list') drawList()
    project = {}
    const pref = request('roost.project')
      .then((result) => {
        if (token !== version) return
        project = result
        const dest = tabOf(find(result.preferred))
        if (
          initial &&
          dest &&
          page === 'list' &&
          !search &&
          !scope &&
          document.activeElement === document.body
        ) {
          tab = dest
          drawList()
        } else update()
      })
      .catch(() => {
        if (token === version) project = {}
      })
    const parents = new Set(
      rows.filter((r) => r.active && r.parent && r.kind !== 'cluster').map((r) => r.parent),
    )
    for (const name of parents) void loadChildren(name, token)
    await pref
  } catch (e) {
    if (!inventoryReady || !rows.length) main.replaceChildren(button('重试', () => refresh(true)))
    notify('无法读取连接。' + e.message, true)
    throw e
  }
}
async function loadChildren(name, token) {
  const children = rows.filter((r) => r.parent === name && r.kind !== 'cluster')
  const kube = find(name)?.kind === 'cluster'
  try {
    const items = kube
      ? (await action(name, 'pods')).pods
      : (await request('roost.docker', { name })).containers
    if (token !== version) return
    for (const r of children) {
      const match = items.find((x) =>
        kube
          ? x.pod === r.pod && x.container === r.container
          : x.name === r.container || x.id?.startsWith(r.container),
      )
      statuses.set(
        r.name,
        !match
          ? { state: '未找到' }
          : kube
            ? { state: match.uid === r.uid ? match.phase : 'Pod 已重建' }
            : match,
      )
    }
  } catch {
    if (token !== version) return
    for (const r of children) statuses.set(r.name, { state: '状态未知' })
  }
  update()
}
function update() {
  if (page === 'list') drawRows()
}
function intro() {
  const box = group('intro', el('h2', '', '添加第一个环境'))
  for (const [kind, title, hint] of [
    ['host', 'SSH 物理机', '导入 SSH 配置或手动输入地址'],
    ['docker', 'Docker', '从远程主机选择容器'],
    ['pod', 'Kubernetes', '通过 SSH 主机连接集群，选择已有 Pod'],
  ]) {
    const b = button('', () => add(kind), 'choice')
    const label = el('span', '', title)
    label.append(el('small', '', hint))
    b.append(icon(kind), label)
    box.append(b)
  }
  box.append(
    group(
      'intro-links',
      button('使用指南', () => guide(backToList), 'link'),
      button(
        '查看示例',
        () => {
          ++version
          demo = true
          scope = search = ''
          rows = demoRows()
          readings.clear()
          project = {}
          statuses.clear()
          statuses.set('kernel-lab', { state: 'running', image: 'cuda:12.8' })
          statuses.set('train-0', { state: 'Running' })
          tab = 'host'
          drawList()
        },
        'link',
      ),
    ),
  )
  main.append(box)
}
function drawList() {
  if (demo)
    top(
      '示例 · 只读',
      null,
      button(
        '退出示例',
        async () => {
          rows = []
          main.replaceChildren()
          tab = ''
          await refresh(true)
        },
        'link',
      ),
    )
  else
    top(
      'GPU Roost',
      null,
      rows.length && tool('refresh', '刷新', () => refresh()),
      tool('settings', '设置', settings),
      rows.length && tool('add', '添加' + labels[tab], () => add(tab)),
    )
  main.replaceChildren()
  if (!rows.length) {
    intro()
    return
  }
  const tabs = group('tabs')
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', '资源类型')
  const keys = Object.keys(kinds)
  for (const k of keys) {
    const b = button(kinds[k], () => selectTab(k), 'tab')
    b.id = 'tab-' + k
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', String(tab === k))
    b.setAttribute('aria-controls', 'panel-' + k)
    b.tabIndex = tab === k ? 0 : -1
    b.append(el('span', 'count', list(k).length))
    tabs.append(b)
    b.onkeydown = (e) => {
      const pos = keys.indexOf(k)
      const index = {
        ArrowRight: (pos + 1) % keys.length,
        ArrowLeft: (pos + keys.length - 1) % keys.length,
        Home: 0,
        End: keys.length - 1,
      }[e.key]
      if (Number.isInteger(index)) {
        e.preventDefault()
        selectTab(keys[index])
      }
    }
  }
  const toolbar = group('toolbar', tabs)
  main.append(toolbar)
  for (const k of keys) {
    const p = el('section')
    p.id = 'panel-' + k
    p.hidden = tab !== k
    p.setAttribute('role', 'tabpanel')
    p.setAttribute('aria-labelledby', 'tab-' + k)
    main.append(p)
  }
  const panel = document.getElementById('panel-' + tab)
  const bar = group('bar')
  const choices = tab === 'host' ? ['已连接', '未连接'] : list(parentType()).map((r) => r.name)
  if (!choices.includes(scope)) scope = ''
  const selector = el('select')
  const all = { host: '全部状态', pod: '全部集群', docker: '全部主机' }[tab]
  selector.setAttribute('aria-label', all)
  selector.add(new Option(all, ''))
  for (const name of choices) selector.add(new Option(name, name))
  selector.value = scope
  selector.onchange = () => {
    scope = selector.value
    drawRows()
  }
  const q = el('input')
  q.type = 'search'
  q.placeholder = '搜索名称或地址'
  q.value = search
  bar.hidden = !search && !scope
  q.setAttribute('aria-label', '搜索资源')
  q.oninput = () => {
    search = q.value
    drawRows()
  }
  const toggle = tool('search', '搜索', () => {
    bar.hidden = !bar.hidden
    toggle.setAttribute('aria-expanded', String(!bar.hidden))
    if (!bar.hidden) q.focus()
    else {
      selector.value = scope = q.value = search = ''
      drawRows()
    }
  })
  q.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      toggle.click()
      toggle.focus()
    }
  }
  toggle.setAttribute('aria-expanded', String(!bar.hidden))
  toolbar.append(toggle)
  bar.append(q, selector)
  if (!demo && tab === 'pod')
    panel.append(group('cluster-link', button('管理集群', clusters, 'link')))
  const entries = el('div')
  entries.id = 'entries'
  panel.append(bar, entries)
  drawRows()
}
function drawRows() {
  const entries = document.getElementById('entries')
  if (!entries) return
  const active = entries.contains(document.activeElement) ? document.activeElement : null
  const focusName = active?.getAttribute('aria-label') || active?.textContent
  entries.replaceChildren()
  const targets = list(tab).filter((r) => {
    if (scope && (tab === 'host' ? r.active !== (scope === '已连接') : r.parent !== scope))
      return false
    return [r.name, r.target, r.parent, r.container, r.pod, find(r.parent)?.namespace].some((v) =>
      v?.toLowerCase().includes(search.toLowerCase().trim()),
    )
  })
  const unconfigured =
    tab === 'pod' && !demo && !search
      ? list('cluster').filter(
          (c) => (!scope || scope === c.name) && !targets.some((t) => t.parent === c.name),
        )
      : []
  if (!targets.length && !unconfigured.length) {
    const filtered = search || scope || demo
    const text = {
      pod: '选择集群中的 Pod 和容器',
      docker: '选择 SSH 主机上的容器',
      host: '从 SSH 配置导入或手动添加',
    }[tab]
    entries.append(
      group(
        'empty',
        el('p', '', filtered ? '没有匹配的资源' : text),
        button(
          filtered ? '清除筛选' : '添加' + labels[tab],
          () => (filtered ? selectTab(tab) : add(tab)),
          'primary',
        ),
      ),
    )
  }
  const sections = new Map()
  for (const target of targets) {
    const key = target.parent || state(target)[0]
    if (!sections.has(key)) sections.set(key, [])
    sections.get(key).push(target)
  }
  const order = ['已连接', 'SSH 未连接', '配置错误']
  const groups = [...sections]
  if (tab === 'host') groups.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
  for (const [name, members] of groups) {
    const heading = el(
      'h3',
      'section-title',
      tab === 'host' && name === 'SSH 未连接' ? '未连接' : name,
    )
    if (tab !== 'host') heading.translate = false
    entries.append(
      group(
        'section-heading',
        tab === 'host' ? badge(members[0]) : icon(tab === 'pod' ? 'pod' : 'host'),
        heading,
        el('span', 'count', members.length),
      ),
    )
    for (const r of members) {
      const b = button(r.name, () => detail(r), 'name')
      const [status, tone] = state(r)
      const open = r.issue
        ? button('查看原因', () => detail(r), 'link')
        : r.active
          ? tool('shell', '打开终端 ' + r.name, () => shell(r))
          : button('登录', () => shell(r), 'link')
      const tools = group(
        'tools',
        !demo && open,
        tool('more', '详情与设置 ' + r.name, () => detail(r)),
      )
      const title = group(
        'title',
        icon(r.kind),
        b,
        project.preferred === r.name && el('span', 'tag mark', '默认'),
      )
      const desc =
        tab === 'host'
          ? r.target + (r.port ? ':' + r.port : '')
          : tab === 'docker'
            ? [r.container !== r.name && r.container, statuses.get(r.name)?.image]
                .filter(Boolean)
                .join(' · ')
            : [find(r.parent)?.namespace, r.pod !== r.name && r.pod, r.container]
                .filter(Boolean)
                .join(' · ')
      const shared = r.kind === 'host' && r.active && r.shared && el('span', 'state', '共享 SSH')
      if (shared) shared.title = '使用系统 SSH 配置中的连接。GPU Roost 不会关闭它。'
      const subtitle = el('span', 'address', shared && desc === r.name ? '' : desc)
      subtitle.translate = false
      const row = group(
        'entry',
        group('line', title, tools),
        group('meta', shared, r.parent && el('span', 'state ' + tone, status), subtitle),
      )
      if (r.active && !unavailable(r)) {
        const key = demo ? r.name : r.key
        row.append(
          gpuSection(r.name, hardware.get(key), readings.get(key), () => {
            if (readings.has(key)) readings.delete(key)
            else loadGpu(r)
            drawRows()
          }),
        )
      }
      entries.append(row)
    }
  }
  for (const c of unconfigured) {
    entries.append(
      group(
        'entry',
        group(
          'line',
          button(c.name, () => detail(c), 'name'),
          button('添加 Pod', () => add('pod', c.name), 'link'),
        ),
        el('p', 'muted', c.parent + ' · ' + c.namespace + ' · 暂未添加 Pod'),
      ),
    )
  }
  if (active)
    [...entries.querySelectorAll('button')]
      .find((b) => (b.getAttribute('aria-label') || b.textContent) === focusName)
      ?.focus({ preventScroll: true })
}
function unavailable(r) {
  return ['Pod 已重建', '未找到', 'exited', 'paused', 'Failed', 'Pending', 'Succeeded'].includes(
    statuses.get(r.name)?.state,
  )
}
function loadGpu(r, previous) {
  const key = demo ? r.name : r.key
  const entry = { loading: true, data: previous?.data, at: previous?.at }
  readings.set(key, entry)
  const result = demo
    ? Promise.resolve(demoGpu(r))
    : request('roost.gpus', { name: r.name, key: r.key })
  result
    .then((data) => {
      if (readings.get(key) === entry) hardware.set(key, modelLabel(data.devices))
      entry.data = data
      entry.at = new Date().toLocaleTimeString()
    })
    .catch((e) => {
      entry.error = e.message
    })
    .finally(() => {
      entry.finished = Date.now()
      entry.loading = false
      if (readings.get(key) === entry && page === 'list') drawRows()
    })
}
function add(kind, parent = '', item = null) {
  if (kind === 'pod' && !list('cluster').length) kind = 'cluster'
  navigate('form')
  top((item ? '编辑' : '添加') + labels[kind], item ? () => detail(item) : backToList)
  const root = group('stack')
  main.append(root)
  showForm(
    {
      root,
      rows,
      aliases,
      request,
      add,
      notify,
      saved: async (name) => {
        await refresh()
        const r = find(name)
        if (!r) {
          backToList()
          return
        }
        tab = tabOf(r)
        scope = search = ''
        detail(r)
        notify(
          item
            ? '已保存'
            : r.kind === 'cluster'
              ? '集群已添加，接下来选择 Pod。'
              : r.active
                ? '已添加。可在下方设置 Agent 权限。'
                : '已添加。打开终端登录后，返回列表刷新。',
        )
      },
    },
    kind,
    item,
    parent,
  )
  main.focus()
}
function clusters() {
  navigate('clusters')
  top(
    'Kubernetes 集群',
    backToList,
    tool('add', '添加集群', () => add('cluster')),
  )
  for (const r of list('cluster')) {
    main.append(
      group(
        'entry',
        group(
          'line',
          button(r.name, () => detail(r), 'name'),
          button('添加 Pod', () => add('pod', r.name)),
        ),
        el('p', 'muted', r.parent + ' · ' + r.namespace + ' · ' + r.context),
      ),
    )
  }
  if (!list('cluster').length)
    main.append(button('添加第一个集群', () => add('cluster'), 'primary'))
  main.focus()
}
function settings() {
  navigate('settings')
  top('设置', backToList)
  const language = button(
    localeLabel(),
    () => {
      toggleLocale()
      settings()
    },
    'language',
  )
  const checkbox = el('input')
  checkbox.type = 'checkbox'
  checkbox.checked = autoRefresh
  checkbox.onchange = () => {
    autoRefresh = checkbox.checked
    try {
      sessionStorage.setItem('refresh-gpu', autoRefresh ? 'on' : 'off')
    } catch {}
  }
  const refreshLabel = el('label', 'preference')
  refreshLabel.append(
    group('pref-copy', el('span', '', '自动刷新'), el('small', '', '仅在展开时每 30 秒刷新')),
    checkbox,
  )
  const link = (id, text, fn) => {
    const b = button('', fn, 'choice')
    b.setAttribute('aria-label', text)
    b.append(icon(id), el('span', '', text))
    return b
  }
  main.append(
    group(
      'preferences',
      group('preference', el('span', '', '语言'), language),
      refreshLabel,
      link('agent', 'Agent 接入', setupPage),
      link('help', '使用指南', () => guide(settings)),
    ),
  )
  main.focus()
}
async function setupPage() {
  navigate('setup')
  top('Agent 接入', settings)
  const root = group('stack')
  main.append(root)
  main.focus()
  await showSetup(root, request)
}
function guide(back) {
  navigate('guide')
  top('使用指南', back)
  const body = group('stack')
  for (const [name, text] of [
    ['连接服务器', '导入 SSH 主机或填写 user@host。已有共享连接时会自动复用。若显示未连接，点「登录」完成认证后刷新。'],
    [
      'Docker 和 K8s',
      '先登录宿主机。Docker 可直接发现运行中的容器。K8s 使用开发机上的 kubeconfig，选择上下文和命名空间后再添加 Pod。',
    ],
    [
      'GPU 读数',
      '在列表中展开 GPU。圆条和旁边的百分比表示显存占用，右侧百分比表示计算利用率。编号旁的蓝点表示已有申请。容器只显示内部可见设备，读数可能包含其他进程的用量。',
    ],
    [
      '让 Agent 使用',
      '在环境详情中开启只读或执行权限。在 Orca 设置的 MCP servers 中启用 gpu-roost，并确认 gpu-roost 在 PATH 中。可先让 Agent 列出已授权的环境。',
    ],
    [
      '默认环境',
      '在本地工作区打开目标详情，设为默认。CLI 在该目录可用点号代替目标名。默认环境不会自动获得执行权限。',
    ],
  ])
    body.append(group('stack', el('h3', '', name), el('p', '', text)))

  main.append(body)
  main.focus()
}
async function shell(r) {
  const answer = await action(r.name, 'shell')
  if (answer.message) notify(answer.message)
}
function confirmAction(area, message, label, fn) {
  const go = button(
    label,
    async () => {
      area.replaceChildren()
      await fn()
    },
    'primary',
  )
  const cancel = button('取消', () => area.replaceChildren())
  area.replaceChildren(group('stack hint', el('p', '', message), group('row', cancel, go)))
  cancel.focus()
}
function detail(r) {
  navigate('detail', r.name)
  top(
    labels[r.kind],
    r.kind === 'cluster' ? clusters : backToList,
    !demo && button('编辑', () => add(r.kind, r.parent, r), 'link'),
  )
  const body = group('stack')
  main.append(body)
  const cluster = r.kind === 'cluster'
  body.classList.add('detail')
  const heading = group('title', icon(cluster ? 'pod' : r.kind), el('h2', 'name', r.name))
  const status = cluster ? null : group('title', badge(r), el('small', '', state(r)[0]))
  const info = group('facts')
  for (const [label, value] of [
    ['SSH', r.target && r.target + (r.port ? ':' + r.port : '')],
    [r.kind === 'pod' ? '集群' : '物理机', r.parent],
    ['上下文', r.context],
    ['命名空间', cluster ? r.namespace : find(r.parent)?.namespace],
    ['Pod', r.pod],
    ['容器', r.container],
    ['工作目录', r.cwd],
  ]) {
    if (!value) continue
    const text = el('span', '', value)
    text.translate = false
    info.append(el('small', '', label), text)
  }
  if (r.kind === 'host' && r.method) {
    info.append(el('small', '', '连接方式'), el('span', '', r.method === 'direct' ? '直连' : r.method))
    if (r.active)
      info.append(el('small', '', '连接复用'), el('span', '', r.shared ? '系统共享' : '插件管理'))
  }
  body.append(group('line', heading, status), info)
  if (r.issue || r.notice) body.append(el('p', 'error', r.issue || r.notice))
  const output = group('stack result')
  const operate = async (op, id) => {
    output.replaceChildren(el('p', '', '读取中…'))
    try {
      const res = await action(r.name, op, id)
      if (res.message) notify(res.message)
      if (op === 'pods') {
        output.replaceChildren(
          ...res.pods.map((p) => el('p', '', p.pod + ' / ' + p.container + ' · ' + p.phase)),
        )
        if (!res.pods.length) output.append(el('p', '', '没有 Pod'))
      } else if (op === 'jobs') {
        output.replaceChildren()
        for (const row of (res.output || '没有后台任务').split('\n')) {
          const job = row.match(/j-[0-9a-f]{8}-[0-9a-f]{3}/)?.[0]
          output.append(
            group(
              'row',
              el('small', '', row),
              job && button('日志', () => operate('logs', job), 'link'),
            ),
          )
        }
      } else output.replaceChildren(el('pre', '', res.output || '没有输出'))
    } catch (e) {
      output.replaceChildren(el('p', 'error', e.message))
    }
  }
  const controls = group('row controls')
  if (cluster) {
    controls.append(
      button('添加 Pod', () => add('pod', r.name), 'primary'),
      button('查看 Pod', () => operate('pods')),
      button('工作负载', () => operate('workloads')),
      button('模板', () => operate('templates')),
    )
  } else if (r.issue) {
    controls.append(button('重新检查', async () => {
      await refresh()
      const updated = find(r.name)
      if (page !== 'detail' || current !== r.name) return
      if (updated) detail(updated)
      else backToList()
    }))
  } else {
    controls.append(
      button(r.active ? '打开终端' : '登录', () => shell(r), 'primary'),
      button('验证连接', () => operate('check')),
      button('后台任务', () => operate('jobs')),
    )
    if (r.kind === 'pod') controls.append(button('Pod 日志', () => operate('pod-logs')))
  }
  if (!demo) body.append(controls, output)
  if (demo) {
    main.focus()
    return
  }
  const confirm = group('stack')
  if (!cluster) {
    const access = r.grant?.access || 'off'
    const select = el('select')
    select.setAttribute('aria-label', 'Agent 权限')
    for (const [k, v] of Object.entries(grants)) select.add(new Option(v, k))
    select.value = access
    const pending = group('stack')
    select.onchange = () => {
      const next = select.value
      select.value = access
      if (next === access) return
      const apply = async () => {
        await request('roost.access', { name: r.name, key: r.key, access: next })
        await refresh()
        if (page === 'detail' && current === r.name && find(current)) detail(find(current))
      }
      confirmAction(
        pending,
        next === 'execute'
          ? '允许本机 MCP 客户端以远程账户执行任意命令。只向可信客户端授权。'
          : next === 'read'
            ? '允许读取 GPU、任务和日志，日志可能包含敏感信息。'
            : '关闭后续访问，已运行的任务会继续。',
        '确认' + grants[next],
        apply,
      )
    }
    body.append(
      group(
        'stack access',
        group('line', el('h3', '', 'Agent 权限'), select),
        pending,
        el('small', '', '仅限制 MCP 和 gpu-roost agent。具备本机 Shell 权限的程序仍可直接使用 SSH。'),
      ),
    )
    if (project.workspaceId) {
      const selected = project.preferred === r.name
      const ws = project.workspaceId
      body.append(
        button(selected ? '取消当前工作区默认环境' : '设为当前工作区默认环境', async () => {
          project = await request('roost.bind', {
            workspaceId: ws,
            name: selected ? null : r.name,
            key: r.key,
          })
          if (page === 'detail' && current === r.name) {
            detail(r)
            notify(project.preferred ? '默认环境 · ' + project.preferred : '已取消绑定')
          }
        }),
      )
    }
    const cmd = el('code', '', 'gpu-roost shell ' + r.name)
    body.append(
      group(
        'line',
        cmd,
        button(
          '复制命令',
          async () => {
            try {
              await navigator.clipboard.writeText(cmd.textContent)
              notify('已复制')
            } catch {
              const range = document.createRange()
              range.selectNodeContents(cmd)
              window.getSelection().removeAllRanges()
              window.getSelection().addRange(range)
              notify('已选中命令，请按 ⌘C 复制')
            }
          },
          'link',
        ),
      ),
    )
  }
  const more = el('details')
  more.append(el('summary', '', '更多操作'))
  if (!r.parent)
    more.append(
      button('添加容器', () => add('docker', r.name)),
      button('添加集群', () => add('cluster', r.name)),
    )
  if (!r.parent && r.active && !r.shared)
    more.append(
      button('断开专用连接', () =>
        confirmAction(confirm, '断开 ' + r.name + ' 的 SSH 连接？', '断开', async () => {
          await action(r.name, 'disconnect')
          await refresh()
          backToList()
        }),
      ),
    )
  more.append(
    button(
      '移除',
      () =>
        confirmAction(
          confirm,
          '从本机移除 ' + r.name + '？远端资源不受影响。',
          '确认移除',
          async () => {
            await request('roost.remove', { name: r.name })
            await refresh()
            backToList()
          },
        ),
      'danger',
    ),
  )
  body.append(more, confirm)
  main.focus()
}
document.addEventListener('keydown', (e) => {
  if (
    e.key === 'Escape' &&
    !e.defaultPrevented &&
    page !== 'list' &&
    !e.target.matches('input,select,textarea')
  )
    header.querySelector('.back')?.click()
})
function refreshExpanded() {
  if (!autoRefresh || demo || document.hidden || page !== 'list') return
  for (const section of main.querySelectorAll('.gpu-section[data-name]')) {
    const target = find(section.dataset.name)
    const entry = target?.active && readings.get(target.key)
    if (entry?.data && !entry.loading && !entry.error && Date.now() - entry.finished >= 30000)
      loadGpu(target, entry)
  }
}
setInterval(refreshExpanded, 5000)
document.addEventListener('visibilitychange', refreshExpanded)
installLocale()
top('GPU Roost', null, tool('settings', '设置', settings))
refresh(true).catch(() => {})
