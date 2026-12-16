#!/usr/bin/env node
import {
  lookup,
  change,
  aliases,
  validate,
  summary,
  setAccess,
  readRegistry,
  identity,
} from '../src/registry.mjs'
import {
  overview,
  route,
  connect,
  command,
  executeRemote,
  capture,
  openShell,
  disconnect,
} from '../src/transport.mjs'
import { dashboard, selectGpu, selectionFlags, schedule } from '../src/dashboard.mjs'
import { launch, scopedJobs, logs } from '../src/jobs.mjs'

import { clusterQuery, contexts, parsePods, podCommand } from '../src/kube.mjs'

import { dispatch, mcpDispatcher } from '../src/agent.mjs'
import { bind, preferred } from '../src/binding.mjs'

const help = `oremote access 名称 off|read|execute   仅控制 agent 和 MCP 工具入口
oremote bind 名称 | unbind | which     为当前目录和子目录指定默认目标，命令中用 . 引用
oremote agent discover                仅列出获授权目标和项目首选项
oremote agent gpu|jobs [名称]          仅查询获授权目标
oremote agent exec|run 名称 -- 程序 [参数...]
oremote agent pick [--count N] [--min-free MiB] [--max-util 百分比]
oremote agent logs 名称 任务ID
oremote mcp [--read-only] [--only 名称1,名称2] 启动本地 stdio MCP
oremote dashboard [名称] [--watch]    全部目标的 GPU 状态，持续查看每 15 秒更新
oremote pick [名称] [--count N] [--min-free MiB] [--max-util 百分比]
oremote reserve [名称] [同上] [--minutes 分钟] | release 预留凭据
oremote schedule 目标1,目标2 [选卡条件] [--apply] -- 程序 参数
oremote tasks [名称]                  汇总各目标的后台任务
oremote sync 名称 [文件...] [--apply] [--overwrite]
oremote list [--json]                 列出目标和 SSH 主连接状态
oremote list --summary                仅输出数量，便于分享诊断信息
oremote aliases                       列出 ~/.ssh/config 的 Host
oremote add 名称 [用户@]主机 [目录]    添加 SSH 主机，复用 SSH 配置
oremote docker 名称 宿主机 容器 [目录]  收藏容器
oremote contexts 主机 配置路径           列出远端 kubeconfig 的上下文
oremote cluster 名称 主机 配置路径 上下文 命名空间
oremote pods 集群 [--json]              列出 Pod 和各容器
oremote workloads|templates 集群        查看工作负载或配置目录下的 YAML 文件
oremote pod 别名 集群 Pod名 容器 [目录]   将选定的 Pod 和 UID 保存到清单
oremote pod-logs 别名                   读取所选容器最近日志
oremote gpu 名称                        查看 NVIDIA 显卡状态
oremote remove 名称                   仅从清单移除
oremote connect|shell|check 名称       登录、打开终端或验证
oremote containers 宿主机              查看运行中的容器
oremote exec 名称 [--cwd /路径] -- 程序 [参数...]
oremote run 名称 [--label 任务名] [--cwd /路径] -- 程序 [参数...]
oremote jobs 名称                     查看最近 50 个任务
oremote logs 名称 任务ID               查看末尾日志
oremote disconnect 名称               关闭插件专用连接，拒绝关闭共享连接`
async function main([op, name, ...args]) {
  if (!op || op === '--help' || op === 'help') return console.log(help)
  const print = (value) => console.log(JSON.stringify(value, null, 2))
  if (op === 'access') {
    if (args.length !== 1) throw Error('用法：oremote access 名称 off|read|execute')
    setAccess(name, args[0])
    return
  }
  if (op === 'bind' || op === 'unbind') {
    if (args.length || (op === 'unbind' ? name !== undefined : !name))
      throw Error('用法：oremote bind 名称 或 oremote unbind')
    return bind(op === 'bind' ? name : null)
  }
  if (op === 'which') {
    const target = preferred()
    if (!target) throw Error('当前目录没有有效的项目绑定')
    return console.log(target)
  }
  if (op === 'schedule') return print(await schedule(name, args))
  if (['pick', 'reserve', 'release'].includes(op))
    return print(
      await selectGpu(
        op,
        [name, ...args].filter((x) => x !== undefined),
      ),
    )
  if (op === 'agent') {
    if (name === 'pick') return print(await dispatch('pick', selectionFlags(args)))
    if (name === 'discover' && args.length) throw Error('discover 无需参数')
    const [target, sep, ...argv] = args
    if (['exec', 'run'].includes(name) && sep !== '--') throw Error('使用 -- 分隔命令')
    return print(await dispatch(name, { name: target === '.' ? preferred() : target, id: sep, argv }))
  }
  if (op === 'mcp') {
    const { serveMcp } = await import('../src/mcp.mjs')
    return serveMcp(mcpDispatcher([name, ...args].filter((a) => a !== undefined)))
  }
  if (
    name === '.' &&
    ['connect', 'shell', 'check', 'exec', 'run', 'jobs', 'logs', 'gpu', 'sync'].includes(op)
  ) {
    name = preferred()
    if (!name) throw Error('当前目录没有有效的项目绑定')
  }
  if (op === 'dashboard' || op === 'tasks') {
    const flags = [name, ...args].filter((x) => x !== undefined)
    const watch = flags.includes('--watch') && op === 'dashboard'
    const targets = flags.filter((x) => x !== '--watch')
    if (targets.length > 1 || (!watch && flags.includes('--watch'))) throw Error(help)
    const { setTimeout: delay } = await import('node:timers/promises')
    do {
      print(await dashboard(op === 'dashboard' ? 'gpu' : 'tasks', { name: targets[0] }))
      if (watch) await delay(15000)
    } while (watch)
    return
  }
  if (op === 'list') {
    if (args.length || (name && !['--json', '--summary'].includes(name)))
      throw Error('用法：oremote list [--json | --summary]')
    const rows = await overview()
    if (name === '--summary') return console.log(JSON.stringify(summary(rows)))
    if (name === '--json') return console.log(JSON.stringify(rows, null, 2))
    for (const t of rows)
      console.log(
        [
          t.name,
          t.active ? 'SSH ready' : 'no master',
          t.target || [t.parent, t.namespace, t.pod, t.container].filter(Boolean).join('/'),
          t.cwd || '~',
          t.issue || '',
        ].join('\t'),
      )
    return
  }
  if (op === 'aliases') return console.log(aliases().join('\n'))
  if (op === 'add') {
    change('', { name, target: args[0], cwd: args[1] })
    return
  }
  if (op === 'docker') {
    if (!args[0]) throw Error('缺少宿主机')
    change('', { name, parent: args[0], container: args[1], cwd: args[2] })
    return
  }
  if (op === 'cluster') {
    const [parent, kubeconfig, context, namespace] = args
    change('', { kind: 'cluster', name, parent, kubeconfig, context, namespace })
    return
  }
  if (op === 'pod') {
    const [parent, pod, container, cwd] = args
    const { item, host } = lookup(parent)
    if (item.kind !== 'cluster' || !pod || !container) throw Error('请提供集群、Pod 和容器名')
    const r = await route(host)
    await connect(r)
    const match = parsePods(await capture(r, clusterQuery(item, 'pods'))).find(
      (x) => x.pod === pod && x.container === container,
    )
    if (!match) throw Error('未找到指定 Pod 容器，请刷新列表')
    change('', { ...match, name, parent, cwd })
    return
  }
  if (op === 'remove') {
    change(name, null)
    return
  }
  const rows = readRegistry()
  const { item, host } = lookup(name, rows)
  const key = identity(name, rows)
  if (op === 'sync') {
    const { syncProject } = await import('../src/sync.mjs')
    return syncProject(item, host, args)
  }
  if (['contexts', 'pods', 'workloads', 'templates', 'pod-logs'].includes(op)) {
    if (op === 'contexts' ? item.parent : item.kind !== (op === 'pod-logs' ? 'pod' : 'cluster'))
      throw Error('目标类型不符')
    const cmd =
      op === 'contexts'
        ? contexts(args[0])
        : op === 'pod-logs'
          ? podCommand(item, null)
          : clusterQuery(item, op)
    const r = await route(host)
    await connect(r)
    if (op === 'pods') {
      const pods = parsePods(await capture(r, cmd))
      if (args[0] === '--json') console.log(JSON.stringify(pods, null, 2))
      else for (const row of pods) console.log([row.pod, row.container, row.phase].join('\t'))
    } else process.exitCode = await executeRemote(r, cmd)
    return
  }
  if (item.kind === 'cluster' && op !== 'connect')
    throw Error('集群请使用 pods、workloads 或 templates，登录终端请选择具体 Pod')
  let argv,
    target = item
  switch (op) {
    case 'connect':
      break
    case 'disconnect':
      if (item.parent) throw Error('请对宿主机使用此命令')
      return disconnect(await route(host))
    case 'shell':
      break
    case 'gpu':
      argv = [
        'nvidia-smi',
        '--query-gpu=index,name,utilization.gpu,memory.used,memory.total',
        '--format=csv',
      ]
      break
    case 'check':
      argv = ['sh', '-c', 'hostname && id -un && pwd']
      break
    case 'containers':
      if (item.parent) throw Error('请选择宿主机')
      target = { ...host, cwd: '' }
      argv = ['docker', 'ps', '--format', '{{.Names}}\t{{.Status}}']
      break
    case 'jobs':
      argv = scopedJobs(args[0] === '--legacy' ? undefined : key)
      target = { ...item, cwd: '' }
      break
    case 'logs':
      argv = logs(args[0], args[1] === '--legacy' ? undefined : key)
      target = { ...item, cwd: '' }
      break
    case 'exec':
    case 'run': {
      let label
      if (op === 'run' && args[0] === '--label') {
        args.shift()
        label = args.shift()
        if (!label) throw Error('缺少任务名')
      }
      if (args[0] === '--cwd') {
        args.shift()
        const cwd = args.shift()
        if (!cwd) throw Error('缺少目录')
        target = { ...item, cwd: validate({ ...item, cwd }).cwd }
      }
      if (args.shift() !== '--' || !args.length) throw Error(help)
      argv = op === 'run' ? launch(args, key, label) : args
      break
    }
    default:
      throw Error(help)
  }
  const r = await route(host)
  await connect(r)
  if (op === 'connect') return console.log('SSH 已连接', host.name)
  process.exitCode =
    op === 'shell' ? await openShell(r, target) : await executeRemote(r, command(target, argv))
}
main(process.argv.slice(2)).catch((e) => {
  console.error(
    process.argv[2] === 'list' && process.argv.includes('--summary')
      ? '无法读取统计信息，请检查清单和 SSH 配置'
      : e.message,
  )
  process.exitCode = 1
})
