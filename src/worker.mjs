import { registerSetup } from './setup.mjs'
import { clusterQuery, parsePods, podCommand, contexts } from './kube.mjs'
import { bind, preferred } from './binding.mjs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import {
  aliases,
  validate,
  change,
  lookup,
  validContainer,
  setAccess,
  identity,
  readRegistry,
} from './registry.mjs'
import { overview, route, command, line, capture, disconnect } from './transport.mjs'
import { collectHostGpuSnapshot, containerGpu } from './host-gpu.mjs'
import { resourceLedger } from './dashboard.mjs'
import { scopedJobs, logs } from './jobs.mjs'

async function localTerminal(orca, name) {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx?.workspaceId) throw Error('请先在 Orca 选中一个本地工作区')
  const { workspaces } = await orca.host.call('workspace.list')
  const ws = workspaces.find((w) => w.id === ctx.workspaceId)
  if (!ws || (ws.hostId !== 'local' && ws.hostId !== null))
    throw Error('请切换到本地工作区，避免在远端嵌套 SSH')
  const cli = fileURLToPath(new URL('../bin/gpu-roost.mjs', import.meta.url))
  const node =
    ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].find((p) => existsSync(p)) ||
    'node'
  if (!existsSync(cli)) throw Error('未找到插件内的 gpu-roost.mjs')
  await orca.host.call('terminal.create', {
    workspaceId: ws.id,
    title: 'SSH · ' + name,
    command: line([node, cli, 'shell', name]),
  })
  return { message: '已创建终端。完成登录后，点刷新查看连接。' }
}
async function localProject(orca) {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx?.workspaceId) return null
  const { workspaces } = await orca.host.call('workspace.list')
  const ws = workspaces.find((item) => item.id === ctx.workspaceId)
  if (!ws || (ws.hostId !== 'local' && ws.hostId !== null)) return null
  return typeof ws.path === 'string' && isAbsolute(ws.path) && existsSync(ws.path) ? ws : null
}

function projectSummary(ws) {
  return { workspaceId: ws.id, preferred: preferred(readRegistry(), ws.path), name: ws.name }
}

export default function activate(orca) {
  registerSetup(orca)
  orca.panels.handle('roost.project', async () => {
    const ws = await localProject(orca)
    return ws ? projectSummary(ws) : {}
  })
  orca.panels.handle('roost.bind', async ({ workspaceId, name, key }) => {
    const ws = await localProject(orca)
    if (!ws || ws.id !== workspaceId) throw Error('请刷新并确认当前本地工作区')
    if (name !== null && (!key || identity(name, readRegistry()) !== key))
      throw Error('目标已更改，请刷新后重试')
    bind(name, ws.path)
    return projectSummary(ws)
  })
  orca.panels.handle('roost.docker', async ({ name }, { signal }) => {
    const { item } = lookup(name, readRegistry())
    if (item.kind !== 'host') throw Error('请选择 SSH 主机')
    const output = await capture(
      await route(item),
      command({ ...item, cwd: '' }, ['docker', 'ps', '-a', '--format', '{{json .}}']),
      signal,
    )
    const containers = []
    for (const line of output.split('\n')) {
      if (!line.trim()) continue
      const record = JSON.parse(line)
      const { Names: name, Image: image, State: state } = record
      if (validContainer(name) && typeof image === 'string' && typeof state === 'string')
        containers.push({
          name,
          image,
          state,
          ...(typeof record.ID === 'string' ? { id: record.ID } : {}),
        })
    }
    return { containers }
  })
  orca.panels.handle('roost.sshMethod', async ({ target, port }) => {
    const host = validate({ name: 'preview', target, port })
    return { method: (await route(host)).method }
  })
  orca.panels.handle('roost.list', async () => {
    const rows = readRegistry()
    return {
      rows: (await overview(rows)).map((t) => ({ ...t, key: identity(t.name, rows) })),
      aliases: aliases(),
    }
  })
  orca.panels.handle('roost.access', ({ name, access, key }) => {
    if (!key) throw Error('请刷新目标')
    setAccess(name, access, key)
    return { message: '已更新 Agent 访问权限' }
  })
  orca.panels.handle('roost.gpus', async ({ name, key }, { signal }) => {
    const rows = readRegistry()
    const { item, host } = lookup(name, rows)
    if (!key || key !== identity(name, rows)) throw Error('连接已更改，请刷新')
    if (item.kind === 'cluster') throw Error('请先选择 Pod 容器')
    if (item.parent) return containerGpu(item, host, signal)
    const models = {}
    const { snapshot, claims } = await resourceLedger({
      rows,
      signal,
      collect: (targets, options) =>
        collectHostGpuSnapshot(targets, {
          ...options,
          references: [name],
          models,
          processDetails: false,
        }),
    })
    const target = snapshot.data.hosts.find((h) => h.connectionRefs.includes(name))
    if (!target) throw Error('无法读取主机信息，请检查 SSH 连接')
    function claimInfo(key) {
      const match = key && claims?.claims.find(c => c.state === 'active' && c.canonicalKeys.includes(key))
      return match
        ? {
            claimed: true,
            owner: match.ownerLabels?.displayName || match.owner.subject,
            purpose: match.purpose.displayText,
            expiresAt: match.expiresAt,
          }
        : { claimed: false }
    }
    const devices = snapshot.data.physicalGpus
      .filter((g) => g.hostKey === target.key)
      .map((g) => ({
        index: g.gpuIndex.value ?? null,
        model: models[g.key] ?? null,
        memory: g.memory.value ?? null,
        percent: g.utilization.value?.percent ?? null,
        processes: g.processSummary.value?.observedCount ?? null,
        ...claimInfo(g.key),
      }))
    if (!devices.length && !snapshot.coverage.completedScopes.includes('gpu-telemetry:' + target.key))
      throw Error('请检查 nvidia-smi 是否可用')
    return { devices, claimsUnknown: !claims, stale: snapshot.freshness.state === 'stale' }
  })
  orca.panels.handle('roost.save', async ({ old, item }) => {
    if (!item) throw Error('缺少目标')
    change(old, item)
    return { message: '已保存 ' + item.name }
  })
  orca.panels.handle('roost.remove', async ({ name }) => {
    change(name, null)
    return { message: '已移除 ' + name + '，远端和 SSH 配置未变更' }
  })
  orca.panels.handle('roost.action', async ({ name, op, id }, { signal }) => {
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
      op === 'check'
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
