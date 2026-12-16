import { readRegistry, lookup, identity, validName } from './registry.mjs'
import { preferred } from './binding.mjs'
import { overview, command, route, capture } from './transport.mjs'
import { launch, logs } from './jobs.mjs'

export function mcpDispatcher(args) {
  let readOnly = false
  let only
  while (args.length) {
    const flag = args.shift()
    if (flag === '--read-only' && !readOnly) readOnly = true
    else if (flag === '--only' && !only) {
      const names = args.shift()?.split(',')
      if (!names?.every(validName)) throw Error('请指定允许的目标名称')
      only = new Set(names)
    } else throw Error('用法：oremote mcp [--read-only] [--only 名称1,名称2]')
  }
  return (op, input) => dispatch(op, input, { readOnly, only })
}

export async function dispatch(op, input = {}, { readOnly = false, only } = {}) {
  let rows
  try {
    rows = readRegistry()
  } catch {
    throw Error('无法读取本机清单，请在插件中检查配置')
  }

  const allowed = rows.filter((t) => t.grant && (!only || only.has(t.name)))
  const t = allowed.find((r) => r.name === input.name)
  if (op === 'discover') {
    const current = preferred(rows)
    const targets = (await overview(rows, allowed)).map(({ name, active, kind, grant }) => ({
      name,
      kind,
      active,
      access: readOnly ? 'read' : grant.access,
    }))
    return { targets, preferred: targets.some((t) => t.name === current) ? current : null }
  }
  if (!['gpu', 'pick', 'jobs', 'logs', 'exec', 'run'].includes(op)) throw Error('不支持的 Agent 操作')
  if (!t && (input.name !== undefined || !['gpu', 'pick', 'jobs'].includes(op)))
    throw Error('未授权此操作')
  if (['run', 'exec'].includes(op) && (readOnly || t.grant.access !== 'execute'))
    throw Error('未授权执行')
  if (op === 'jobs' || op === 'gpu' || op === 'pick') {
    const targets = await overview(rows, t ? [t] : allowed)
    if (op === 'jobs') {
      const { taskBoard } = await import('./tasks.mjs')
      return taskBoard(rows, targets)
    }
    const { scanGpu, pickGpu } = await import('./gpu.mjs')
    const snapshot = await scanGpu(targets, undefined, rows)
    return op === 'pick'
      ? pickGpu(snapshot, input)
      : snapshot.map((s) => (s.error ? { name: s.name, error: '无法读取 GPU', gpus: [] } : s))
  }
  const { item, host } = lookup(t.name, rows)
  const key = identity(t.name, rows)
  const { argv, label, id } = input
  if (
    op !== 'logs' &&
    (!Array.isArray(argv) ||
      !argv[0] ||
      argv.length > 256 ||
      argv.some((a) => typeof a !== 'string' || a.includes('\0')) ||
      JSON.stringify(argv).length > 32000)
  )
    throw Error('无效命令参数')
  const args = op === 'logs' ? logs(id, key) : op === 'run' ? launch(argv, key, label) : argv
  const target = op === 'logs' ? { ...item, cwd: '' } : item
  let output
  try {
    output = await capture(await route(host), command(target, args))
  } catch (e) {
    if (op === 'logs') throw Error('无法读取该任务的日志，请核对任务和连接')
    const code = /^远端退出码 (\d+)/.exec(e.message)?.[1]
    if (code) throw Error('远端退出码 ' + code)
    throw Error('远端结果未确认，请检查连接和已有任务，避免重复执行')
  }
  if (op === 'run') {
    if (!/^j-[a-f0-9]{8}-[a-f0-9]{3}$/.test(output))
      throw Error('未确认任务 ID，请先检查任务，避免重复启动')
    return { name: t.name, id: output }
  }
  return { name: t.name, output }
}
