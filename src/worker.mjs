import { clusterQuery, parsePods, podCommand, contexts } from './kube.mjs'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import {
  aliases,
  change,
  lookup,
  validContainer,
  setAccess,
  identity,
  readRegistry,
} from './registry.mjs'
import { overview, route, command, line, capture, disconnect } from './transport.mjs'
import { dashboard } from './dashboard.mjs'
import { scopedJobs, logs } from './jobs.mjs'

async function localTerminal(orca, name) {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx?.workspaceId) throw Error('请先在 Orca 选中一个本地工作区')
  const { workspaces } = await orca.host.call('workspace.list')
  const ws = workspaces.find((w) => w.id === ctx.workspaceId)
  if (!ws || (ws.hostId !== 'local' && ws.hostId !== null))
    throw Error('请切换到本地工作区，避免在远端嵌套 SSH')
  const cli = fileURLToPath(new URL('../bin/oremote.mjs', import.meta.url))
  const node =
    ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].find((p) => existsSync(p)) ||
    'node'
  if (!existsSync(cli)) throw Error('未找到插件内的 oremote.mjs')
  await orca.host.call('terminal.create', {
    workspaceId: ws.id,
    title: 'SSH · ' + name,
    command: line([node, cli, 'shell', name]),
  })
  return { message: '已创建终端。完成登录后，点刷新查看连接。' }
}
export default function activate(orca) {
  orca.panels.handle('fleet.list', async () => {
    const rows = readRegistry()
    return {
      rows: (await overview(rows)).map((t) => ({ ...t, key: identity(t.name, rows) })),
      aliases: aliases(),
    }
  })
  orca.panels.handle('fleet.access', ({ name, access, key }) => {
    if (!key) throw Error('请刷新目标')
    setAccess(name, access, key)
    return { message: '已更新 Agent 访问权限' }
  })
  orca.panels.handle('fleet.dashboard', ({ view }, { signal }) => dashboard(view, { signal }))
  orca.panels.handle('fleet.tick', async (_, { signal }) => {
    const { setTimeout: delay } = await import('node:timers/promises')
    await delay(15000, undefined, { signal })
    return null
  })
  orca.panels.handle('fleet.save', async ({ old, item }) => {
    if (!item) throw Error('缺少目标')
    change(old, item)
    return { message: '已保存 ' + item.name }
  })
  orca.panels.handle('fleet.remove', async ({ name }) => {
    change(name, null)
    return { message: '已移除 ' + name + '，远端和 SSH 配置未变更' }
  })
  orca.panels.handle('fleet.action', async ({ name, op, id }, { signal }) => {
    const rows = readRegistry()
    const { item, host } = lookup(name, rows)
    const key = identity(name, rows)
    if (item.kind === 'cluster') {
      const cmd = clusterQuery(item, op)
      const output = await capture(await route(host), cmd, signal)
      if (op === 'pods') return { pods: parsePods(output) }
      return { output: output.slice(0, 32000) }
    }
    if (op === 'shell') return localTerminal(orca, name)
    const r = await route(host)
    if (op === 'contexts' && !item.parent) return { output: await capture(r, contexts(id), signal) }
    if (op === 'pod-logs' && item.kind === 'pod')
      return { output: await capture(r, podCommand(item, null), signal) }
    if (op === 'disconnect' && !item.parent) {
      await disconnect(r)
      return { message: '已关闭插件专用连接' }
    }
    if (op === 'containers' && !item.parent) {
      const output = await capture(
        r,
        command({ ...item, cwd: '' }, ['docker', 'ps', '--format', '{{.Names}}']),
        signal,
      )
      return { containers: output.split('\n').filter(validContainer).sort().slice(0, 200) }
    }
    const target = op === 'check' ? item : { ...item, cwd: '' }
    const argv =
      op === 'gpu'
        ? [
            'nvidia-smi',
            '--query-gpu=index,name,utilization.gpu,memory.used,memory.total',
            '--format=csv',
          ]
        : op === 'check'
          ? ['sh', '-c', 'hostname && id -un && pwd']
          : op === 'jobs'
            ? scopedJobs(key)
            : op === 'logs'
              ? logs(id, key)
              : null
    if (!argv) throw Error('不支持此操作')
    const output = await capture(r, command(target, argv), signal)
    return { output: output.slice(-16384) }
  })
}
