import { launch } from './jobs.mjs'
import { overview, capture, route, command } from './transport.mjs'
import { readRegistry, lookup, identity } from './registry.mjs'
import { checkDuration, scanGpu, pickGpu, reserveGpu, releaseGpu } from './gpu.mjs'
import { taskBoard } from './tasks.mjs'

export async function dashboard(view, { signal, name, rows = readRegistry() } = {}) {
  const targets = rows.filter((t) => t.kind !== 'cluster' && (name === undefined || t.name === name))
  if (name !== undefined && !targets.length) throw Error('请选择具体目标')
  const states = await overview(rows, targets)
  const updated = new Date().toISOString()
  if (view === 'tasks') return { updated, tasks: await taskBoard(rows, states, signal) }
  if (view !== 'gpu') throw Error('看板类型错误')
  const snapshot = await scanGpu(states, signal, rows)
  return { updated, snapshot, choice: pickGpu(snapshot) }
}

export function selectionFlags(args, allowMinutes = false) {
  const options = {}
  const keys = { '--count': 'count', '--min-free': 'minFree', '--max-util': 'maxUtil' }
  if (allowMinutes) keys['--minutes'] = 'minutes'
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2)
    if (!Object.hasOwn(keys, flag) || !/^\d+$/.test(value) || Object.hasOwn(options, keys[flag]))
      throw Error('选卡参数需要成对、唯一的选项与整数')
    options[keys[flag]] = Number(value)
  }
  checkDuration(options.minutes)
  return options
}

export async function selectGpu(op, args) {
  if (op === 'release') {
    if (args.length !== 1) throw Error('需要提供一个预留凭据')
    return { released: await releaseGpu(args[0]) }
  }
  const target = args[0] && !args[0].startsWith('--') ? args.shift() : undefined
  const options = selectionFlags(args, op === 'reserve')
  pickGpu([], options)
  const { snapshot } = await dashboard('gpu', { name: target })
  if (op === 'reserve') return reserveGpu(snapshot, options)
  return pickGpu(snapshot, options)
}

export async function schedule(names, args) {
  const separator = args.indexOf('--')
  if (!names || separator < 0 || !args[separator + 1])
    throw Error('用法：oremote schedule 目标1,目标2 [选卡条件] [--apply] -- 程序 参数')
  const flags = args.slice(0, separator)
  const apply = flags.includes('--apply')
  if (apply) flags.splice(flags.indexOf('--apply'), 1)
  const options = selectionFlags(flags, true)
  pickGpu([], options)
  const rows = readRegistry()
  const candidates = [...new Set(names.split(','))].map((name) => {
    const t = rows.find((t) => t.name === name && t.kind !== 'cluster')
    if (!t) throw Error('未知目标或选中了集群，请指定具体主机或容器')
    return t
  })
  const snapshot = await scanGpu(await overview(rows, candidates), undefined, rows)
  if (!apply) return pickGpu(snapshot, options)
  const choice = await reserveGpu(snapshot, options)
  if (!choice) throw Error('没有满足条件的 GPU，未启动任务')
  const { name, gpus, token } = choice
  const { item, host } = lookup(name, rows)
  const argv = [
    'env',
    'CUDA_VISIBLE_DEVICES=' + gpus.map((g) => g.uuid).join(','),
    ...args.slice(separator + 1),
  ]
  const cmd = command(item, launch(argv, identity(name, rows), 'GPU'))
  try {
    const id = await capture(await route(host), cmd)
    if (!/^j-[a-f0-9]{8}-[a-f0-9]{3}$/.test(id)) throw Error('未收到任务 ID')
    return { ...choice, id }
  } catch (e) {
    throw Error(
      e.message +
        '。请先检查 oremote jobs ' +
        name +
        '，确认未启动再释放预留，避免重复执行。释放命令为 oremote release ' +
        token,
    )
  }
}
