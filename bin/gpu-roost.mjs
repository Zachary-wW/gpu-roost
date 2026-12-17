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
import { dashboard } from '../src/dashboard.mjs'
import { launch, scopedJobs, logs } from '../src/jobs.mjs'

import { clusterQuery, contexts, parsePods, podCommand } from '../src/kube.mjs'

import { dispatch, mcpDispatcher } from '../src/agent.mjs'
import { bind, preferred } from '../src/binding.mjs'
import { collectHostGpuSnapshot, containerGpu } from '../src/host-gpu.mjs'
import { createClaimService, parseClaimFlags } from '../src/claim-service.mjs'

const help = `gpu-roost access 名称 off|read|execute   仅控制 agent 和 MCP 工具入口
gpu-roost bind 名称 | unbind | which     为当前目录和子目录指定默认目标，命令中用 . 引用
gpu-roost agent discover                仅列出获授权目标和项目首选项
gpu-roost agent gpu|jobs [名称]          仅查询获授权目标
gpu-roost agent exec|run 名称 -- 程序 [参数...]
gpu-roost agent logs 名称 任务ID
gpu-roost agent claims_list|claims_get|claims_acquire|claims_renew|claims_release [--json 对象]
gpu-roost mcp [--read-only] [--only 名称1,名称2] 启动本地 stdio MCP
gpu-roost dashboard [名称] [--watch]    全部目标的 GPU 状态，持续查看每 15 秒更新
gpu-roost claim 主机 --gpus 0,1 --duration 2h --purpose 用途 [--interruptible true|false] 默认不可中断
gpu-roost release CLAIM_ID             仅释放本地快捷申请
gpu-roost claims list [--owner issuer:subject] [--target-key 键] [--state 状态]
gpu-roost claims get CLAIM_ID
gpu-roost claims acquire --target JSON [重复] --duration-ms 毫秒 --interruptible true|false --purpose 文本 --idempotency 键
gpu-roost claims renew|release --claim ID --capability 凭据 --generation 代数 --duration-ms 毫秒 --interruptible true|false --purpose 文本 --idempotency 键
gpu-roost tasks [名称]                  汇总各目标的后台任务
gpu-roost sync 名称 [文件...] [--apply] [--overwrite]
gpu-roost list [--json]                 列出目标和 SSH 主连接状态
gpu-roost list --summary                仅输出数量，便于分享诊断信息
gpu-roost aliases                       列出 ~/.ssh/config 的 Host
gpu-roost add 名称 [用户@]主机 [目录]    添加 SSH 主机，复用 SSH 配置
gpu-roost docker 名称 宿主机 容器 [目录]  收藏容器
gpu-roost contexts 主机 配置路径           列出远端 kubeconfig 的上下文
gpu-roost cluster 名称 主机 配置路径 上下文 命名空间
gpu-roost pods 集群 [--json]              列出 Pod 和各容器
gpu-roost workloads|templates 集群        查看工作负载或配置目录下的 YAML 文件
gpu-roost pod 别名 集群 Pod名 容器 [目录]   将选定的 Pod 和 UID 保存到清单
gpu-roost pod-logs 别名                   读取所选容器最近日志
gpu-roost gpu 名称                        读取主机快照或容器可见 GPU
gpu-roost remove 名称                   仅从清单移除
gpu-roost connect|shell|check 名称       登录、打开终端或验证
gpu-roost containers 宿主机              查看运行中的容器
gpu-roost exec 名称 [--cwd /路径] -- 程序 [参数...]
gpu-roost run 名称 [--label 任务名] [--cwd /路径] -- 程序 [参数...]
gpu-roost jobs 名称                     查看最近 50 个任务
gpu-roost logs 名称 任务ID               查看末尾日志
gpu-roost disconnect 名称               关闭插件专用连接，拒绝关闭共享连接`
async function main([op, name, ...args]) {
  if (!op || op === '--help' || op === 'help') return console.log(help)
  const print = (value) => console.log(JSON.stringify(value, null, 2))
  if (op === 'access') {
    if (args.length !== 1) throw Error('用法：gpu-roost access 名称 off|read|execute')
    setAccess(name, args[0])
    return
  }
  if (op === 'bind' || op === 'unbind') {
    if (args.length || (op === 'unbind' ? name !== undefined : !name))
      throw Error('用法：gpu-roost bind 名称 或 gpu-roost unbind')
    return bind(op === 'bind' ? name : null)
  }
  if (op === 'which') {
    const target = preferred()
    if (!target) throw Error('当前目录没有有效的项目绑定')
    return console.log(target)
  }
  if (op === 'claim' || op === 'release') {
    const { quickClaim } = await import('../src/claim-cli.mjs')
    const result = await quickClaim(op, name === '.' ? preferred() : name, args, { rows: readRegistry() })
    if (!['acquired', 'released'].includes(result.status)) process.exitCode = 1
    return print(result)
  }
  if (op === 'claims') {
    const operation = name
    if (!['list', 'get', 'acquire', 'renew', 'release'].includes(operation)) throw Error('用法：gpu-roost claims list|get|acquire|renew|release [选项]')
    const positional = operation === 'get' && args.length === 1 ? args[0] : undefined
    const input = parseClaimFlags(positional ? [] : args)
    if (positional) input.claimId = positional
    if (operation === 'list' && input.owner) {
      const at = input.owner.indexOf(':')
      input.owner = { issuer: input.owner.slice(0, at), subject: input.owner.slice(at + 1) }
      if (at < 1 || !input.owner.subject) throw Error('--owner 使用 issuer:subject')
    }
    const rows = readRegistry()
    return print(await createClaimService({ rows }).dispatch(operation, input))
  }
  if (op === 'agent') {
    if (name === 'discover' && args.length) throw Error('discover 无需参数')
    const [target, sep, ...argv] = args
    if (['exec', 'run'].includes(name) && sep !== '--') throw Error('使用 -- 分隔命令')
    if (name?.startsWith('claims_')) {
      if (args.length !== 2 || target !== '--json') throw Error('使用 --json 传入申请参数')
      return print(await dispatch(name, JSON.parse(sep)))
    }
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
      throw Error('用法：gpu-roost list [--json | --summary]')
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
  if (op === 'gpu') {
    if (item.parent) return print(await containerGpu(item, host))
    return print(await collectHostGpuSnapshot(rows, { references: [name], processDetails: false }))
  }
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
    case 'check':
      argv = ['sh', '-c', 'hostname && id -un && pwd']
      break
    case 'containers':
      if (item.parent) throw Error('请选择宿主机')
      target = { ...host, cwd: '' }
      argv = ['docker', 'ps', '--format', '{{.Names}}\t{{.Status}}']
      break
    case 'jobs':
      if (args.length) throw Error('用法：gpu-roost jobs 名称')
      argv = scopedJobs(key)
      target = { ...item, cwd: '' }
      break
    case 'logs':
      if (args.length !== 1) throw Error('用法：gpu-roost logs 名称 任务ID')
      argv = logs(args[0], key)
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
