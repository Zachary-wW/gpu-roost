import { clusterFields, podFields } from './kube.mjs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'

export const home = homedir()
export const dir = join(home, '.config', 'gpu-roost')
const file = process.env.GPU_ROOST_CONFIG || join(dir, 'targets.json')
export const validName = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(s)
export const validContainer = (s) =>
  typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(s)
const validHost = (s) =>
  typeof s === 'string' &&
  /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$/.test(s)

export function validate(t) {
  if (!validName(t?.name)) throw Error('名称以字母或数字开头，可包含 . _ -，最长 63 位')
  const cwd = t.cwd ?? ''
  if (
    typeof cwd !== 'string' ||
    (cwd && !cwd.startsWith('/')) ||
    /[\x00-\x1f\x7f]/.test(cwd) ||
    cwd.length > 1024
  )
    throw Error('工作目录应为远端绝对路径，也可以留空')
  if (t.kind === 'cluster' || t.kind === 'pod') {
    if (!validName(t.parent)) throw Error('请指定上级目标')
    return {
      name: t.name,
      parent: t.parent,
      ...(t.kind === 'pod' ? { ...podFields(t), cwd } : clusterFields(t)),
    }
  }
  if (t.kind && !['host', 'docker'].includes(t.kind)) throw Error('不支持的目标类型')
  if ((t.kind === 'docker' && !t.parent) || (t.kind === 'host' && t.parent)) throw Error('目标层级错误')
  if (t.parent) {
    if (!validName(t.parent) || !validContainer(t.container)) throw Error('请检查宿主机和容器名')
    return { kind: 'docker', name: t.name, parent: t.parent, container: t.container, cwd }
  }
  if (!validHost(t.target)) throw Error('请输入 SSH 别名或 user@host，端口请单独填写')
  const port = t.port == null ? '' : String(t.port)
  if (port && (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535)) throw Error('端口应在 1 到 65535 之间')
  if (t.detachProxy !== undefined && typeof t.detachProxy !== 'boolean') throw Error('代理模式格式错误')
  return {
    kind: 'host',
    name: t.name,
    target: t.target,
    port,
    detachProxy: t.detachProxy ?? false,
    cwd,
  }
}
export function checkRegistry(list) {
  if (!Array.isArray(list) || list.length > 500) throw Error('机器清单格式错误或超过 500 个目标')
  const rows = list.map(validate)
  // Unknown connection options must never silently change the SSH route.
  for (const [i, row] of rows.entries()) {
    if (
      row.kind === 'host' &&
      Object.keys(list[i]).some((key) => key !== 'grant' && !Object.hasOwn(row, key))
    )
      throw Error('主机配置包含不支持的字段，请检查 SSH 配置')
  }
  if (new Set(rows.map((t) => t.name)).size !== rows.length) throw Error('名称已存在')
  for (const t of rows)
    if (
      t.parent &&
      !rows.some((h) => h.kind === (t.kind === 'pod' ? 'cluster' : 'host') && t.parent === h.name)
    )
      throw Error('找不到对应的主机或集群。移除前请先移除关联目标。')
  for (const [i, t] of rows.entries()) {
    const grant = list[i].grant
    if (
      t.kind !== 'cluster' &&
      ['read', 'execute'].includes(grant?.access) &&
      grant.key === identity(t.name, rows)
    )
      t.grant = { access: grant.access, key: grant.key }
  }
  return rows
}

export function identity(name, rows) {
  const { item, host } = lookup(name, rows)
  const clean = (t) => t && validate(t)
  return createHash('sha256')
    .update(JSON.stringify([clean(host), clean(item.cluster), clean(item)]))
    .digest('hex')
}
export function readRegistry() {
  try {
    return checkRegistry(JSON.parse(readFileSync(file, 'utf8')))
  } catch (e) {
    if (e.code === 'ENOENT') return []
    if (e instanceof SyntaxError) throw Error('清单 JSON 格式错误，请先备份并检查 targets.json')
    throw e
  }
}
function writeRegistry(mutate) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  const lock = file + '.lock'
  try {
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if (e.code === 'EEXIST') throw Error('清单正在保存，请稍后再试')
    throw e
  }
  try {
    const rows = readRegistry()
    mutate(rows)
    const result = checkRegistry(rows)
    writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    return result
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
    unlinkSync(lock)
  }
}
export function aliases() {
  let config
  try {
    config = readFileSync(join(home, '.ssh', 'config'), 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
  const names = new Set()
  for (const line of config.split('\n')) {
    const hosts = line.split('#')[0].match(/^\s*Host(?:\s*=\s*|\s+)(.+)/i)
    if (hosts)
      for (const token of hosts[1].split(/\s+/)) {
        const host = token.replace(/^"(.+)"$/, '$1')
        if (validHost(host) && !host.includes('@')) names.add(host)
      }
  }
  return [...names].slice(0, 500)
}
export function lookup(name, rows = readRegistry()) {
  const item = rows.find((t) => t.name === name)
  if (!item) throw Error('未找到目标，请先在「GPU Roost」中添加')
  if (item.kind === 'pod') {
    const cluster = rows.find((t) => t.name === item.parent)
    return { item: { ...item, cluster }, host: rows.find((t) => t.name === cluster.parent) }
  }
  return { item, host: item.parent ? rows.find((t) => t.name === item.parent) : item }
}

export function summary(rows) {
  const hosts = rows.filter((r) => r.kind === 'host')
  return {
    hosts: hosts.length,
    connected: hosts.filter((r) => r.active).length,
    configurationErrors: hosts.filter((r) => r.issue).length,
    docker: rows.filter((r) => r.kind === 'docker').length,
    clusters: rows.filter((r) => r.kind === 'cluster').length,
    savedPodContainers: rows.filter((r) => r.kind === 'pod').length,
  }
}

export function change(old, item) {
  return writeRegistry((rows) => {
    const i = rows.findIndex((t) => t.name === old)
    if (old && i < 0) throw Error('找不到原目标，请刷新')
    if (item) {
      const next = validate(item)
      if (old) {
        if (rows[i].kind !== next.kind) throw Error('不能更改目标类型')
        if (
          rows.some((t) => t.parent === old) &&
          ['target', 'port', 'parent', 'context', 'kubeconfig', 'namespace'].some(
            (k) => rows[i][k] !== next[k],
          )
        )
          throw Error('请先移除下级目标再更换连接信息')
        if (rows[i].grant) next.grant = rows[i].grant
        rows[i] = next
        for (const t of rows) if (t.parent === old) t.parent = next.name
      } else rows.push(next)
    } else if (i >= 0) rows.splice(i, 1)
    else throw Error('请指定要移除的目标')
  })
}
export function setAccess(name, access, expected) {
  if (!['off', 'read', 'execute'].includes(access)) throw Error('权限需要 off、read 或 execute')
  return writeRegistry((rows) => {
    const row = rows.find((t) => t.name === name)
    if (!row || row.kind === 'cluster') throw Error('请选择主机或容器')
    const key = identity(name, rows)
    if (expected !== undefined && key !== expected) throw Error('目标已更改，请刷新后重试')
    if (access === 'off') delete row.grant
    else row.grant = { key, access }
  })
}
